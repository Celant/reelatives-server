import type { Hono } from 'hono';

import { mintInvite } from './auth';
import { type Platform, type Statement, statement } from './platform';
import { forgetMember, visiblePerson } from './social';
import { type AppEnv, cleanText, type Ctx, HttpError, inviteLink, newId, now, readJson, sha256Hex } from './util';

const MAX_CHILDREN = 20;
const MAX_GROUPS = 20;
const MAX_RULES = 50;

export interface MemberRow {
  id: string;
  album_id: string;
  account_id: string | null;
  name: string | null;
  role: 'admin' | 'member';
  can_upload: number;
  can_comment: number;
  device_name: string | null;
  created_at: number;
  joined_at: number | null;
}

const me = (m: MemberRow) => ({ id: m.id, name: m.name, role: m.role, canUpload: m.can_upload === 1, canComment: m.can_comment === 1 });

/** The caller's own membership of an album. An album they are not in looks the same as one that does not exist. */
export async function requireMember(p: Platform, c: Ctx, albumId: string): Promise<MemberRow> {
  const row = await p.db.first<MemberRow>('SELECT * FROM members WHERE album_id = ? AND account_id = ?', albumId, c.var.account.id);
  if (!row) throw new HttpError(404, 'Album not found.');
  return row;
}

async function requireAdmin(p: Platform, c: Ctx, albumId: string): Promise<MemberRow> {
  const member = await requireMember(p, c, albumId);
  if (member.role !== 'admin') throw new HttpError(403, 'Only a parent can do that.');
  return member;
}

interface ChildInput {
  nickname: string;
  birthday: string | null;
  dueDate: string | null;
}

function parseChild(input: unknown): ChildInput {
  const raw = (typeof input === 'object' && input !== null ? input : {}) as Record<string, unknown>;
  const nickname = cleanText(raw.nickname, 40);
  if (!nickname) throw new HttpError(400, 'Each child needs a nickname.');
  const birthday = cleanText(raw.birthday, 10);
  const dueDate = cleanText(raw.dueDate, 10);
  if (birthday && !/^\d{4}-\d{2}-\d{2}$/.test(birthday)) throw new HttpError(400, 'birthday must look like 2024-09-04.');
  if (dueDate && !/^\d{4}-\d{2}(-\d{2})?$/.test(dueDate)) throw new HttpError(400, 'dueDate must look like 2027-03 or 2027-03-14.');
  if (birthday && dueDate) throw new HttpError(400, 'A child has a birthday or a due date, not both.');
  return { nickname, birthday, dueDate };
}

const insertChild = (albumId: string, child: ChildInput): Statement =>
  statement(
    'INSERT INTO children (id, album_id, nickname, birthday, due_date, created_at) VALUES (?, ?, ?, ?, ?, ?)',
    newId(),
    albumId,
    child.nickname,
    child.birthday,
    child.dueDate,
    now(),
  );

function insertGroup(albumId: string, name: string, creatorId: string): { id: string; statements: Statement[] } {
  const id = newId();
  return {
    id,
    statements: [
      statement('INSERT INTO share_groups (id, album_id, name, is_everyone, created_at) VALUES (?, ?, ?, 0, ?)', id, albumId, name, now()),
      statement('INSERT INTO group_members (group_id, member_id) VALUES (?, ?)', id, creatorId),
    ],
  };
}

/**
 * Groups the member belongs to. A group only decides who receives a photo, and only parents ever
 * learn that groups exist. A parent cannot see a group they are not in.
 */
export async function ownGroups(p: Platform, memberId: string) {
  return p.db.all<{ id: string; name: string }>(
    'SELECT g.id, g.name FROM share_groups g JOIN group_members gm ON gm.group_id = g.id WHERE gm.member_id = ? ORDER BY g.created_at, g.rowid',
    memberId,
  );
}

/** Every keep-apart rule in an album, as the two lists of people it separates. */
async function keepApartRules(p: Platform, albumId: string) {
  const rows = await p.db.all<{ rule_id: string; side: number; member_id: string }>(
    `SELECT s.rule_id, s.side, s.member_id FROM keep_apart_sides s JOIN keep_apart r ON r.id = s.rule_id
     WHERE r.album_id = ? ORDER BY r.created_at, r.rowid, s.rowid`,
    albumId,
  );
  const rules = new Map<string, { id: string; a: string[]; b: string[] }>();
  for (const row of rows) {
    const rule = rules.get(row.rule_id) ?? { id: row.rule_id, a: [], b: [] };
    (row.side === 0 ? rule.a : rule.b).push(row.member_id);
    rules.set(row.rule_id, rule);
  }
  return [...rules.values()];
}

/** Reads and checks the two sides of a keep-apart rule. Parents are never part of one. */
async function keepApartSides(p: Platform, admin: MemberRow, body: { a?: unknown; b?: unknown }): Promise<{ a: string[]; b: string[] }> {
  const relatives = new Set((await p.db.all<{ id: string }>("SELECT id FROM members WHERE album_id = ? AND role = 'member'", admin.album_id)).map((row) => row.id));
  const side = (value: unknown) => [...new Set(Array.isArray(value) ? value.filter((id): id is string => typeof id === 'string') : [])];
  const a = side(body.a);
  const b = side(body.b);
  if (a.length === 0 || b.length === 0) throw new HttpError(400, 'Choose at least one person on each side.');
  if ([...a, ...b].some((id) => !relatives.has(id))) throw new HttpError(400, 'Only relatives in this album can be kept apart.');
  if (a.some((id) => b.includes(id))) throw new HttpError(400, 'Someone cannot be on both sides.');
  return { a, b };
}

const keepApartMembers = (ruleId: string, a: string[], b: string[]): Statement[] => [
  ...a.map((memberId) => statement('INSERT INTO keep_apart_sides (rule_id, side, member_id) VALUES (?, 0, ?)', ruleId, memberId)),
  ...b.map((memberId) => statement('INSERT INTO keep_apart_sides (rule_id, side, member_id) VALUES (?, 1, ?)', ruleId, memberId)),
];

/** How many things relatives have added that no parent has decided about yet. */
async function waitingCount(p: Platform, albumId: string): Promise<number> {
  const row = await p.db.first<{ n: number }>('SELECT COUNT(*) AS n FROM media WHERE album_id = ? AND waiting = 1 AND deleted_at IS NULL', albumId);
  return row?.n ?? 0;
}

/** Takes someone out of every keep-apart rule, and drops any rule left with an empty side. */
export const forgetKeepApart = (memberId: string, albumId: string): Statement[] => [
  statement('DELETE FROM keep_apart_sides WHERE member_id = ?', memberId),
  statement(
    `DELETE FROM keep_apart_sides WHERE rule_id IN (
       SELECT r.id FROM keep_apart r WHERE r.album_id = ?
         AND (SELECT COUNT(DISTINCT side) FROM keep_apart_sides s WHERE s.rule_id = r.id) < 2)`,
    albumId,
  ),
  statement('DELETE FROM keep_apart WHERE album_id = ? AND id NOT IN (SELECT rule_id FROM keep_apart_sides)', albumId),
];

async function albumDetail(p: Platform, member: MemberRow) {
  const album = await p.db.first<{ id: string; name: string; house_rules: string; seen_by: number }>('SELECT id, name, house_rules, seen_by FROM albums WHERE id = ?', member.album_id);
  if (!album) throw new HttpError(404, 'Album not found.');
  const children = await p.db.all<{ id: string; nickname: string; birthday: string | null; due_date: string | null }>(
    'SELECT id, nickname, birthday, due_date FROM children WHERE album_id = ? ORDER BY created_at, rowid',
    album.id,
  );
  return {
    id: album.id,
    name: album.name,
    houseRules: album.house_rules,
    seenBy: album.seen_by === 1,
    children: children.map((child) => ({ id: child.id, nickname: child.nickname, birthday: child.birthday, dueDate: child.due_date })),
    // Groups and keep-apart rules are for parents. A relative is told nothing of either.
    groups: member.role === 'admin' ? await ownGroups(p, member.id) : [],
    ...(member.role === 'admin' ? { keepApart: await keepApartRules(p, album.id), waiting: await waitingCount(p, album.id) } : {}),
    me: me(member),
  };
}

export function albumRoutes(app: Hono<AppEnv>, p: Platform) {
  /** Signing out on one device ends that device's session only. */
  app.post('/api/signout', async (c) => {
    const secret = (c.req.header('authorization') ?? '').slice('Bearer '.length);
    await p.db.run('DELETE FROM sessions WHERE secret_hash = ?', await sha256Hex(secret));
    return c.json({ ok: true });
  });

  app.get('/api/me', async (c) => {
    const account = c.var.account;
    const albums = await p.db.all<MemberRow & { album_name: string }>(
      `SELECT m.*, a.name AS album_name FROM members m JOIN albums a ON a.id = m.album_id
       WHERE m.account_id = ? ORDER BY a.created_at, a.rowid`,
      account.id,
    );
    const passkeys = (await p.db.first<{ n: number }>('SELECT COUNT(*) AS n FROM passkeys WHERE account_id = ?', account.id))?.n ?? 0;
    return c.json({
      account: { id: account.id, isOwner: account.isOwner, hasPasskey: passkeys > 0, passkeys, canCreateAlbums: account.isOwner || p.config.openSignup },
      albums: albums.map((row) => ({ id: row.album_id, name: row.album_name, me: me(row) })),
    });
  });

  app.post('/api/albums', async (c) => {
    const account = c.var.account;
    if (!account.isOwner && !p.config.openSignup) throw new HttpError(403, 'Only the person who runs this server can create an album.');
    const body = await readJson<{ name?: unknown; myName?: unknown; houseRules?: unknown; children?: unknown; groups?: unknown }>(c);
    const name = cleanText(body.name, 60);
    const myName = cleanText(body.myName, 40);
    if (!name) throw new HttpError(400, 'The album needs a name.');
    if (!myName) throw new HttpError(400, 'Your name in the album is required.');
    const children = Array.isArray(body.children) ? body.children.slice(0, MAX_CHILDREN).map(parseChild) : [];
    const groupNames = (Array.isArray(body.groups) ? body.groups : [])
      .map((group) => cleanText(group, 40))
      .filter((group): group is string => group !== null)
      .slice(0, MAX_GROUPS);

    const albumId = newId();
    const memberId = newId();
    await p.db.batch([
      statement('INSERT INTO albums (id, name, house_rules, created_at) VALUES (?, ?, ?, ?)', albumId, name, cleanText(body.houseRules, 1000) ?? '', now()),
      statement(
        "INSERT INTO members (id, album_id, account_id, name, role, can_upload, can_comment, created_at, joined_at) VALUES (?, ?, ?, ?, 'admin', 1, 1, ?, ?)",
        memberId,
        albumId,
        account.id,
        myName,
        now(),
        now(),
      ),
      ...groupNames.flatMap((group) => insertGroup(albumId, group, memberId).statements),
      ...children.map((child) => insertChild(albumId, child)),
    ]);
    return c.json(await albumDetail(p, await requireMember(p, c, albumId)), 201);
  });

  app.get('/api/albums/:albumId', async (c) => c.json(await albumDetail(p, await requireMember(p, c, c.req.param('albumId')))));

  app.patch('/api/albums/:albumId', async (c) => {
    const admin = await requireAdmin(p, c, c.req.param('albumId'));
    const body = await readJson<{ name?: unknown; houseRules?: unknown; seenBy?: unknown }>(c);
    const name = cleanText(body.name, 60);
    if (body.name !== undefined && !name) throw new HttpError(400, 'The album needs a name.');
    if (name) await p.db.run('UPDATE albums SET name = ? WHERE id = ?', name, admin.album_id);
    if (typeof body.houseRules === 'string') await p.db.run('UPDATE albums SET house_rules = ? WHERE id = ?', body.houseRules.trim().slice(0, 1000), admin.album_id);
    if (typeof body.seenBy === 'boolean') {
      await p.db.run('UPDATE albums SET seen_by = ? WHERE id = ?', body.seenBy ? 1 : 0, admin.album_id);
      // Off means not recorded, so what was recorded goes too.
      if (!body.seenBy) await p.db.run('DELETE FROM media_views WHERE media_id IN (SELECT id FROM media WHERE album_id = ?)', admin.album_id);
    }
    return c.json(await albumDetail(p, admin));
  });

  app.post('/api/albums/:albumId/children', async (c) => {
    const admin = await requireAdmin(p, c, c.req.param('albumId'));
    const count = await p.db.first<{ n: number }>('SELECT COUNT(*) AS n FROM children WHERE album_id = ?', admin.album_id);
    if ((count?.n ?? 0) >= MAX_CHILDREN) throw new HttpError(400, `An album can have up to ${MAX_CHILDREN} children.`);
    await p.db.batch([insertChild(admin.album_id, parseChild(await readJson(c)))]);
    return c.json(await albumDetail(p, admin), 201);
  });

  app.patch('/api/albums/:albumId/children/:childId', async (c) => {
    const admin = await requireAdmin(p, c, c.req.param('albumId'));
    const child = parseChild(await readJson(c));
    const changed = await p.db.run(
      'UPDATE children SET nickname = ?, birthday = ?, due_date = ? WHERE id = ? AND album_id = ?',
      child.nickname,
      child.birthday,
      child.dueDate,
      c.req.param('childId'),
      admin.album_id,
    );
    if (changed !== 1) throw new HttpError(404, 'Child not found.');
    return c.json(await albumDetail(p, admin));
  });

  app.delete('/api/albums/:albumId/children/:childId', async (c) => {
    const admin = await requireAdmin(p, c, c.req.param('albumId'));
    await p.db.run('DELETE FROM children WHERE id = ? AND album_id = ?', c.req.param('childId'), admin.album_id);
    return c.json(await albumDetail(p, admin));
  });

  app.post('/api/albums/:albumId/groups', async (c) => {
    const admin = await requireAdmin(p, c, c.req.param('albumId'));
    const name = cleanText((await readJson<{ name?: unknown }>(c)).name, 40);
    if (!name) throw new HttpError(400, 'The group needs a name.');
    const count = await p.db.first<{ n: number }>('SELECT COUNT(*) AS n FROM share_groups WHERE album_id = ?', admin.album_id);
    if ((count?.n ?? 0) > MAX_GROUPS) throw new HttpError(400, `An album can have up to ${MAX_GROUPS} groups.`);
    await p.db.batch(insertGroup(admin.album_id, name, admin.id).statements);
    return c.json(await albumDetail(p, admin), 201);
  });

  /** A parent renames or deletes a group they are in. Any other group does not exist as far as they can tell. */
  const ownGroup = async (c: Ctx) => {
    const admin = await requireAdmin(p, c, c.req.param('albumId') ?? '');
    const group = (await ownGroups(p, admin.id)).find((entry) => entry.id === c.req.param('groupId'));
    if (!group) throw new HttpError(404, 'Group not found.');
    return { admin, group };
  };

  app.patch('/api/albums/:albumId/groups/:groupId', async (c) => {
    const { admin, group } = await ownGroup(c);
    const name = cleanText((await readJson<{ name?: unknown }>(c)).name, 40);
    if (!name) throw new HttpError(400, 'The group needs a name.');
    await p.db.run('UPDATE share_groups SET name = ? WHERE id = ?', name, group.id);
    return c.json(await albumDetail(p, admin));
  });

  /** What was shared with this group alone falls back to parents only, so deleting never shows a photo to more people. */
  app.delete('/api/albums/:albumId/groups/:groupId', async (c) => {
    const { admin, group } = await ownGroup(c);
    await p.db.batch([
      statement('DELETE FROM media_groups WHERE group_id = ?', group.id),
      statement("UPDATE media SET audience = 'admins' WHERE album_id = ? AND audience = 'groups' AND id NOT IN (SELECT media_id FROM media_groups)", admin.album_id),
      statement('DELETE FROM group_members WHERE group_id = ?', group.id),
      statement('DELETE FROM share_groups WHERE id = ?', group.id),
    ]);
    return c.json(await albumDetail(p, admin));
  });

  /**
   * The people rule: everyone sees everyone, except the people a parent has chosen to keep them
   * apart from. Parents see everyone and are seen by everyone, because they manage the list.
   * Groups are reported to parents only, and only the groups that parent is in.
   */
  app.get('/api/albums/:albumId/members', async (c) => {
    const viewer = await requireMember(p, c, c.req.param('albumId'));
    const isAdmin = viewer.role === 'admin';
    const rows = await p.db.all<MemberRow>('SELECT * FROM members WHERE album_id = ? ORDER BY created_at, rowid', viewer.album_id);
    const groupsOf = new Map<string, string[]>();
    if (isAdmin) {
      const shared = await p.db.all<{ member_id: string; group_id: string }>(
        'SELECT member_id, group_id FROM group_members WHERE group_id IN (SELECT group_id FROM group_members WHERE member_id = ?)',
        viewer.id,
      );
      for (const row of shared) groupsOf.set(row.member_id, [...(groupsOf.get(row.member_id) ?? []), row.group_id]);
    }
    const hidden = new Set(isAdmin ? [] : (await p.db.all<{ id: string }>(`SELECT id FROM members m WHERE m.album_id = ? AND NOT ${visiblePerson(viewer, 'm.id').sql}`, viewer.album_id, ...visiblePerson(viewer, 'm.id').params)).map((row) => row.id));

    const members = rows
      .filter((m) => isAdmin || (m.joined_at !== null && !hidden.has(m.id)))
      .map((m) => ({
        id: m.id,
        name: m.name,
        role: m.role,
        isMe: m.id === viewer.id,
        groupIds: groupsOf.get(m.id) ?? [],
        // The rest is for managing the list, so only admins get it.
        ...(isAdmin
          ? { canUpload: m.can_upload === 1, canComment: m.can_comment === 1, joined: m.joined_at !== null, deviceName: m.device_name, invitedAt: m.created_at }
          : {}),
      }));
    return c.json({ members });
  });

  app.post('/api/albums/:albumId/invites', async (c) => {
    const admin = await requireAdmin(p, c, c.req.param('albumId'));
    const body = await readJson<{ name?: unknown; role?: unknown; canUpload?: unknown; canComment?: unknown; groupIds?: unknown }>(c);
    const role = body.role === 'admin' ? 'admin' : 'member';

    // An admin can only put someone into groups the admin is in; the rest are invisible to them.
    const mine = await ownGroups(p, admin.id);
    const groupIds = new Set<string>();
    for (const id of Array.isArray(body.groupIds) ? body.groupIds : []) {
      if (!mine.some((group) => group.id === id)) throw new HttpError(400, 'Unknown group.');
      groupIds.add(id as string);
    }

    const memberId = newId();
    await p.db.batch([
      statement(
        'INSERT INTO members (id, album_id, name, role, can_upload, can_comment, invited_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
        memberId,
        admin.album_id,
        cleanText(body.name, 40),
        role,
        role === 'admin' || body.canUpload === true ? 1 : 0,
        role === 'admin' || body.canComment !== false ? 1 : 0,
        admin.id,
        now(),
      ),
      ...[...groupIds].map((groupId) => statement('INSERT INTO group_members (group_id, member_id) VALUES (?, ?)', groupId, memberId)),
    ]);
    return c.json({ memberId, link: inviteLink(p, c, await mintInvite(p, 'member', memberId)) }, 201);
  });

  /**
   * Which groups someone is in. A parent decides only for the groups the parent is in; the
   * person's place in any other group is untouched, and stays invisible to this parent.
   */
  app.put('/api/albums/:albumId/members/:memberId/groups', async (c) => {
    const admin = await requireAdmin(p, c, c.req.param('albumId'));
    const member = await p.db.first<MemberRow>('SELECT * FROM members WHERE id = ? AND album_id = ?', c.req.param('memberId'), admin.album_id);
    if (!member) throw new HttpError(404, 'Member not found.');
    const body = await readJson<{ groupIds?: unknown }>(c);
    const mine = (await ownGroups(p, admin.id)).map((group) => group.id);
    const chosen = new Set<string>();
    for (const id of Array.isArray(body.groupIds) ? body.groupIds : []) {
      if (!mine.includes(id as string)) throw new HttpError(400, 'Unknown group.');
      chosen.add(id as string);
    }
    // Nobody is taken out of a group by leaving it off their own list: the creator stays.
    if (member.id === admin.id) throw new HttpError(400, 'You are in every group you can see.');
    await p.db.batch([
      ...mine.map((groupId) => statement('DELETE FROM group_members WHERE group_id = ? AND member_id = ?', groupId, member.id)),
      ...[...chosen].map((groupId) => statement('INSERT INTO group_members (group_id, member_id) VALUES (?, ?)', groupId, member.id)),
    ]);
    return c.json({ memberId: member.id, groupIds: [...chosen] });
  });

  /**
   * Keeps two sets of relatives from seeing each other, anywhere a person can appear. Parents
   * are never part of a rule: they see everyone and everyone sees them.
   */
  app.post('/api/albums/:albumId/keep-apart', async (c) => {
    const admin = await requireAdmin(p, c, c.req.param('albumId'));
    const { a, b } = await keepApartSides(p, admin, await readJson(c));
    const count = await p.db.first<{ n: number }>('SELECT COUNT(*) AS n FROM keep_apart WHERE album_id = ?', admin.album_id);
    if ((count?.n ?? 0) >= MAX_RULES) throw new HttpError(400, `An album can have up to ${MAX_RULES} of these.`);
    const id = newId();
    await p.db.batch([
      statement('INSERT INTO keep_apart (id, album_id, created_at) VALUES (?, ?, ?)', id, admin.album_id, now()),
      ...keepApartMembers(id, a, b),
    ]);
    return c.json(await albumDetail(p, admin), 201);
  });

  app.put('/api/albums/:albumId/keep-apart/:ruleId', async (c) => {
    const admin = await requireAdmin(p, c, c.req.param('albumId'));
    const ruleId = c.req.param('ruleId');
    if (!(await p.db.first('SELECT 1 FROM keep_apart WHERE id = ? AND album_id = ?', ruleId, admin.album_id))) throw new HttpError(404, 'Not found.');
    const { a, b } = await keepApartSides(p, admin, await readJson(c));
    await p.db.batch([statement('DELETE FROM keep_apart_sides WHERE rule_id = ?', ruleId), ...keepApartMembers(ruleId, a, b)]);
    return c.json(await albumDetail(p, admin));
  });

  app.delete('/api/albums/:albumId/keep-apart/:ruleId', async (c) => {
    const admin = await requireAdmin(p, c, c.req.param('albumId'));
    const rule = await p.db.first('SELECT 1 FROM keep_apart WHERE id = ? AND album_id = ?', c.req.param('ruleId'), admin.album_id);
    if (!rule) throw new HttpError(404, 'Not found.');
    await p.db.batch([statement('DELETE FROM keep_apart_sides WHERE rule_id = ?', c.req.param('ruleId')), statement('DELETE FROM keep_apart WHERE id = ?', c.req.param('ruleId'))]);
    return c.json(await albumDetail(p, admin));
  });

  /**
   * A fresh link for someone already in the list: the same invite again if they have not joined,
   * or a way back in on a new phone if they have.
   */
  app.post('/api/albums/:albumId/members/:memberId/link', async (c) => {
    const admin = await requireAdmin(p, c, c.req.param('albumId'));
    const member = await p.db.first<MemberRow>('SELECT * FROM members WHERE id = ? AND album_id = ?', c.req.param('memberId'), admin.album_id);
    if (!member) throw new HttpError(404, 'Member not found.');
    if (member.account_id) {
      // The link signs in as that person's whole account, so it must not reach beyond this album.
      if (member.role === 'admin') throw new HttpError(403, 'Parents sign themselves back in.');
      const other = await p.db.first('SELECT 1 FROM members WHERE account_id = ? AND id != ? LIMIT 1', member.account_id, member.id);
      if (other) throw new HttpError(403, 'This person manages their own sign-in.');
    }
    return c.json({ memberId: member.id, link: inviteLink(p, c, await mintInvite(p, 'member', member.id)) }, 201);
  });

  /** Cancels an invite or removes someone from the album, signing their devices out. */
  app.delete('/api/albums/:albumId/members/:memberId', async (c) => {
    const admin = await requireAdmin(p, c, c.req.param('albumId'));
    const member = await p.db.first<MemberRow>('SELECT * FROM members WHERE id = ? AND album_id = ?', c.req.param('memberId'), admin.album_id);
    if (!member) throw new HttpError(404, 'Member not found.');
    if (member.id === admin.id) throw new HttpError(400, 'You cannot remove yourself.');
    if (member.role === 'admin' && member.joined_at !== null) throw new HttpError(403, 'A parent who has joined cannot be removed by another parent.');

    const statements = [
      statement('UPDATE members SET invited_by = NULL WHERE invited_by = ?', member.id),
      statement('DELETE FROM invites WHERE member_id = ?', member.id),
      statement('DELETE FROM group_members WHERE member_id = ?', member.id),
      ...forgetKeepApart(member.id, admin.album_id),
      // What they added stays in the album, without their name on it.
      statement('UPDATE media SET member_id = NULL WHERE member_id = ?', member.id),
      ...forgetMember(member.id),
      statement('DELETE FROM push_sent WHERE member_id = ?', member.id),
      statement('DELETE FROM members WHERE id = ?', member.id),
    ];
    if (member.account_id) {
      const other = await p.db.first('SELECT 1 FROM members WHERE account_id = ? AND id != ? LIMIT 1', member.account_id, member.id);
      if (!other) statements.push(statement('DELETE FROM sessions WHERE account_id = ?', member.account_id));
    }
    await p.db.batch(statements);
    return c.json({ removed: member.id });
  });
}
