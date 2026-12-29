import type { Hono } from 'hono';

import { type MemberRow, ownGroups, refusal, requireMember, usage } from './albums';
import { type Platform, type Statement, statement } from './platform';
import { notify } from './push';
import { recentRoutes, seenByOn, seenCounts } from './recent';
import { reportRoutes } from './reports';
import { socialCounts, socialRoutes, visiblePerson } from './social';
import { serveStored, type UploadRow } from './uploads';
import { type AppEnv, cleanText, type Ctx, HttpError, newId, now, readJson } from './util';

const DAY_MS = 24 * 60 * 60 * 1000;
const PAGE_SIZE = 60;
const MAX_PAGE_SIZE = 200;
const MAX_EDGE = 20_000;
const MAX_CAPTION = 500;

type Audience = 'everyone' | 'groups' | 'admins';

interface MediaRow {
  id: string;
  album_id: string;
  member_id: string | null;
  kind: 'photo' | 'video';
  file_upload_id: string;
  thumb_upload_id: string;
  width: number;
  height: number;
  duration_ms: number | null;
  caption: string;
  audience: Audience;
  taken_at: number;
  created_at: number;
  /** 1 while something a relative added has not yet been looked at by a parent. */
  waiting: number;
}

/**
 * The photo rule, as one SQL condition on `media m`: an item is visible to the person who added
 * it, to everyone if it is shared with everyone, to parents if it is for parents only, and
 * otherwise only to members of a group it is shared with. Being a parent opens no group.
 *
 * Every read of the media table goes through this, so there is one place to get it right.
 */
function visibleTo(viewer: MemberRow): { sql: string; params: (string | number)[] } {
  return {
    sql: `m.deleted_at IS NULL AND m.album_id = ? AND (
        m.member_id = ?
        OR m.audience = 'everyone'
        OR (m.audience = 'admins' AND ? = 1)
        OR (m.audience = 'groups' AND EXISTS (
          SELECT 1 FROM media_groups mg JOIN group_members gm ON gm.group_id = mg.group_id
          WHERE mg.media_id = m.id AND gm.member_id = ?))
      )
      AND m.id NOT IN (SELECT target_id FROM hidden WHERE member_id = ? AND kind = 'media')
      AND (m.member_id IS NULL OR m.member_id NOT IN (SELECT target_id FROM hidden WHERE member_id = ? AND kind = 'person'))`,
    params: [viewer.album_id, viewer.id, viewer.role === 'admin' ? 1 : 0, viewer.id, viewer.id, viewer.id],
  };
}

/**
 * The people rule, for putting a name on a photo: the viewer learns who added something only if
 * they could see that person in the member list. Otherwise the photo simply has no name on it.
 */
async function visibleNames(p: Platform, viewer: MemberRow): Promise<Map<string, string | null>> {
  const rule = visiblePerson(viewer, 'id');
  const rows = await p.db.all<{ id: string; name: string | null }>(`SELECT id, name FROM members WHERE album_id = ? AND ${rule.sql}`, viewer.album_id, ...rule.params);
  return new Map(rows.map((row) => [row.id, row.name]));
}

/**
 * Tells the people who can now see an item, apart from whoever just acted. Something waiting for
 * the parents says who added it, because parents see everyone. Anything else names nobody: a
 * person kept apart from whoever added it still gets the photo, without the name.
 */
async function announce(p: Platform, row: MediaRow, actor: MemberRow): Promise<void> {
  const album = await p.db.first<{ name: string }>('SELECT name FROM albums WHERE id = ?', row.album_id);
  const who =
    row.audience === 'everyone'
      ? '1 = 1'
      : row.audience === 'admins'
        ? "m.role = 'admin'"
        : 'EXISTS (SELECT 1 FROM media_groups mg JOIN group_members gm ON gm.group_id = mg.group_id WHERE mg.media_id = ? AND gm.member_id = m.id)';
  const people = await p.db.all<{ id: string; notify_new: number }>(
    `SELECT m.id, m.notify_new FROM members m WHERE m.album_id = ? AND m.account_id IS NOT NULL AND m.id != ? AND ${who}`,
    row.album_id,
    actor.id,
    ...(row.audience === 'groups' ? [row.id] : []),
  );
  const ids = people.map((person) => person.id);
  const title = album?.name ?? 'Reelatives';
  if (row.waiting === 1) {
    await notify(p, ids, 'waiting', { title, body: `${actor.name ?? 'A relative'} added something for you to look at.`, url: `/album/${row.album_id}/waiting` });
  } else if (row.audience !== 'admins') {
    // New photos are the one kind a person can switch off for themselves.
    const wanting = people.filter((person) => person.notify_new === 1).map((person) => person.id);
    await notify(p, wanting, 'new', { title, body: 'There is something new to see.', url: `/album/${row.album_id}` });
  }
}

async function present(p: Platform, viewer: MemberRow, rows: MediaRow[]) {
  const names = await visibleNames(p, viewer);
  // Who an item is shared with is for parents to know, and of its groups only the ones that parent is in.
  const isAdmin = viewer.role === 'admin';
  const own = isAdmin ? (await ownGroups(p, viewer.id)).map((group) => group.id) : [];
  const mine = isAdmin ? rows.filter((row) => row.audience === 'groups').map((row) => row.id) : [];
  const groupsOf = new Map<string, string[]>();
  // D1 allows 100 bound values in one query.
  for (let start = 0; start < mine.length; start += 80) {
    const chunk = mine.slice(start, start + 80);
    const links = await p.db.all<{ media_id: string; group_id: string }>(`SELECT media_id, group_id FROM media_groups WHERE media_id IN (${chunk.map(() => '?').join(',')})`, ...chunk);
    for (const link of links) if (own.includes(link.group_id)) groupsOf.set(link.media_id, [...(groupsOf.get(link.media_id) ?? []), link.group_id]);
  }
  const social = await socialCounts(
    p,
    viewer,
    rows.map((row) => row.id),
  );
  // How many have seen each item is for parents, and for whoever added it.
  const countable = rows.filter((row) => isAdmin || row.member_id === viewer.id).map((row) => row.id);
  const seen = countable.length > 0 && rows[0] && (await seenByOn(p, rows[0].album_id)) ? await seenCounts(p, viewer, countable) : null;
  return rows.map((row) => {
    const isMine = row.member_id === viewer.id;
    return {
      id: row.id,
      kind: row.kind,
      width: row.width,
      height: row.height,
      durationMs: row.duration_ms,
      caption: row.caption,
      takenAt: row.taken_at,
      addedAt: row.created_at,
      addedBy: row.member_id !== null && names.has(row.member_id) ? { id: row.member_id, name: names.get(row.member_id) ?? null } : null,
      mine: isMine,
      canDelete: isMine || isAdmin,
      canEdit: isMine || isAdmin,
      canEditCaption: isMine,
      canChangeAudience: isAdmin,
      canComment: viewer.role === 'admin' || viewer.can_comment === 1,
      ...social.get(row.id)!,
      ...(seen && (isAdmin || isMine) ? { seenBy: seen.get(row.id) ?? 0 } : {}),
      ...(isAdmin ? { audience: row.audience, groupIds: groupsOf.get(row.id) ?? [], waiting: row.waiting === 1 } : {}),
      thumb: `/api/media/${row.id}/thumb`,
      file: `/api/media/${row.id}/file`,
    };
  });
}

/** Finds one item the caller is allowed to see. Anything else looks like it does not exist. */
async function requireMedia(p: Platform, c: Ctx): Promise<{ row: MediaRow; viewer: MemberRow }> {
  const id = c.req.param('mediaId') ?? '';
  const found = await p.db.first<{ album_id: string }>('SELECT album_id FROM media WHERE id = ? AND deleted_at IS NULL', id);
  if (!found) throw new HttpError(404, 'Not found.');
  const viewer = await requireMember(p, c, found.album_id).catch(() => null);
  if (!viewer) throw new HttpError(404, 'Not found.');
  const rule = visibleTo(viewer);
  const row = await p.db.first<MediaRow>(`SELECT m.* FROM media m WHERE m.id = ? AND ${rule.sql}`, id, ...rule.params);
  if (!row) throw new HttpError(404, 'Not found.');
  return { row, viewer };
}

async function finishedUpload(p: Platform, c: Ctx, id: unknown, what: string, types: string[]): Promise<UploadRow> {
  const row = typeof id === 'string' ? await p.db.first<UploadRow>('SELECT * FROM uploads WHERE id = ? AND account_id = ?', id, c.var.account.id) : null;
  if (!row) throw new HttpError(400, `The ${what} upload was not found.`);
  if (row.completed_at === null) throw new HttpError(409, `The ${what} has not finished uploading.`);
  if (!types.some((type) => row.content_type.startsWith(type))) throw new HttpError(400, `The ${what} is not the right kind of file.`);
  return row;
}

/**
 * Who a request asks to share with. Only groups the person is in can be chosen: the others do
 * not exist as far as they can tell.
 */
async function chosenAudience(p: Platform, member: MemberRow, body: Record<string, unknown>): Promise<{ audience: Audience; groupIds: string[] }> {
  const audience: Audience = body.audience === 'groups' || body.audience === 'admins' ? body.audience : 'everyone';
  if (audience !== 'groups') return { audience, groupIds: [] };
  const own = new Set((await ownGroups(p, member.id)).map((group) => group.id));
  const groupIds = Array.isArray(body.groupIds) ? [...new Set(body.groupIds.filter((id): id is string => typeof id === 'string'))] : [];
  if (groupIds.length === 0 || groupIds.some((id) => !own.has(id))) throw new HttpError(400, 'Choose groups you belong to.');
  return { audience, groupIds };
}

const wholeNumber = (value: unknown, min: number, max: number): number | null =>
  typeof value === 'number' && Number.isInteger(value) && value >= min && value <= max ? value : null;

export function mediaRoutes(app: Hono<AppEnv>, p: Platform) {
  socialRoutes(app, p, requireMedia, async (q, member, mediaId) => {
    const rule = visibleTo(member);
    return (await q.db.first(`SELECT 1 FROM media m WHERE m.id = ? AND ${rule.sql}`, mediaId, ...rule.params)) !== null;
  });
  recentRoutes(app, p, { visibleTo, present, requireMedia });
  reportRoutes(app, p, requireMedia);

  /** The timeline, newest first, a page at a time. `before` is the `next` value of the previous page. */
  app.get('/api/albums/:albumId/media', async (c) => {
    const viewer = await requireMember(p, c, c.req.param('albumId'));
    const limit = Math.min(Math.max(Number(c.req.query('limit')) || PAGE_SIZE, 1), MAX_PAGE_SIZE);
    const rule = visibleTo(viewer);
    const params = [...rule.params];
    let cursor = '';
    const before = /^(\d+)_([\w-]+)$/.exec(c.req.query('before') ?? '');
    if (before) {
      cursor = 'AND (m.taken_at < ? OR (m.taken_at = ? AND m.id < ?))';
      params.push(Number(before[1]), Number(before[1]), before[2]);
    }
    // For parents: only what relatives have added that no parent has decided about yet.
    if (c.req.query('waiting') === '1') cursor += ' AND m.waiting = 1';
    const rows = await p.db.all<MediaRow>(`SELECT m.* FROM media m WHERE ${rule.sql} ${cursor} ORDER BY m.taken_at DESC, m.id DESC LIMIT ?`, ...params, limit + 1);
    const page = rows.slice(0, limit);
    const last = page[page.length - 1];
    return c.json({ items: await present(p, viewer, page), next: rows.length > limit && last ? `${last.taken_at}_${last.id}` : null });
  });

  /** The years this person has anything from, newest first, for jumping back through a long album. */
  app.get('/api/albums/:albumId/media/years', async (c) => {
    const viewer = await requireMember(p, c, c.req.param('albumId'));
    const rule = visibleTo(viewer);
    const rows = await p.db.all<{ year: number }>(
      `SELECT DISTINCT CAST(strftime('%Y', m.taken_at / 1000, 'unixepoch') AS INTEGER) AS year FROM media m WHERE ${rule.sql} ORDER BY year DESC`,
      ...rule.params,
    );
    return c.json({ years: rows.map((row) => row.year) });
  });

  /**
   * Adds one photo or video. The phone has already uploaded the file and a thumbnail; this ties
   * them to the album and says who may see them. Sending the same file twice returns the first
   * item, so a phone that lost its connection mid-request can simply ask again.
   */
  app.post('/api/albums/:albumId/media', async (c) => {
    const member = await requireMember(p, c, c.req.param('albumId'));
    if (member.role !== 'admin' && member.can_upload !== 1) throw new HttpError(403, 'You can’t add photos to this album.');
    const body = await readJson<Record<string, unknown>>(c);

    const kind = body.kind === 'video' ? 'video' : body.kind === 'photo' ? 'photo' : null;
    if (!kind) throw new HttpError(400, 'kind must be photo or video.');
    const width = wholeNumber(body.width, 1, MAX_EDGE);
    const height = wholeNumber(body.height, 1, MAX_EDGE);
    if (!width || !height) throw new HttpError(400, 'width and height are required.');
    const durationMs = kind === 'video' ? wholeNumber(body.durationMs, 0, 24 * 60 * 60 * 1000) : null;
    // A date in the future would pin an item to the top of the timeline for good.
    const takenAt = Math.min(wholeNumber(body.takenAt, 1, Number.MAX_SAFE_INTEGER) ?? now(), now() + DAY_MS);
    const caption = cleanText(body.caption, MAX_CAPTION) ?? '';

    // What a relative adds goes to the parents, who decide who else sees it.
    const { audience, groupIds } = member.role === 'admin' ? await chosenAudience(p, member, body) : { audience: 'admins' as Audience, groupIds: [] };

    const file = await finishedUpload(p, c, body.fileUploadId, kind, kind === 'video' ? ['video/'] : ['image/']);
    const thumb = await finishedUpload(p, c, body.thumbUploadId, 'thumbnail', ['image/']);
    if (file.id === thumb.id) throw new HttpError(400, 'The file and its thumbnail must be separate uploads.');

    const existing = await p.db.first<MediaRow>('SELECT m.* FROM media m WHERE m.file_upload_id = ? AND m.member_id = ? AND m.deleted_at IS NULL', file.id, member.id);
    if (existing) return c.json((await present(p, member, [existing]))[0]);
    if (await p.db.first('SELECT 1 FROM media WHERE file_upload_id IN (?, ?) OR thumb_upload_id IN (?, ?)', file.id, thumb.id, file.id, thumb.id)) {
      throw new HttpError(409, 'That upload has already been used.');
    }

    const refused = refusal(await usage(p, member.album_id), kind, file.total_size + thumb.total_size);
    if (refused) throw new HttpError(403, refused);

    const id = newId();
    const statements: Statement[] = [
      statement(
        `INSERT INTO media (id, album_id, member_id, kind, file_upload_id, thumb_upload_id, width, height, duration_ms, caption, audience, taken_at, created_at, waiting)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        id,
        member.album_id,
        member.id,
        kind,
        file.id,
        thumb.id,
        width,
        height,
        durationMs,
        caption,
        audience,
        takenAt,
        now(),
        member.role === 'admin' ? 0 : 1,
      ),
      ...groupIds.map((groupId) => statement('INSERT INTO media_groups (media_id, group_id) VALUES (?, ?)', id, groupId)),
    ];
    await p.db.batch(statements);
    const row = await p.db.first<MediaRow>('SELECT m.* FROM media m WHERE m.id = ?', id);
    await announce(p, row!, member);
    return c.json((await present(p, member, [row!]))[0], 201);
  });

  app.get('/api/media/:mediaId', async (c) => {
    const { row, viewer } = await requireMedia(p, c);
    return c.json((await present(p, viewer, [row]))[0]);
  });

  for (const [path, column] of [
    ['file', 'file_upload_id'],
    ['thumb', 'thumb_upload_id'],
  ] as const) {
    app.get(`/api/media/:mediaId/${path}`, async (c) => {
      const { row } = await requireMedia(p, c);
      const upload = await p.db.first<UploadRow>('SELECT * FROM uploads WHERE id = ?', row[column]);
      if (!upload) throw new HttpError(404, 'Not found.');
      return serveStored(p, c, upload);
    });
  }

  /**
   * The person who added something can reword its caption. Who sees it is for parents: any
   * parent who can see an item can share it more widely or less, which is how something a
   * relative added reaches the rest of the family. Narrowing hides it from the others at once;
   * what they already wrote under it stays for those who still can.
   */
  app.patch('/api/media/:mediaId', async (c) => {
    const { row, viewer } = await requireMedia(p, c);
    const body = await readJson<Record<string, unknown>>(c);
    if (body.caption !== undefined && row.member_id !== viewer.id) throw new HttpError(403, 'You can only reword what you added.');
    if (body.audience !== undefined && viewer.role !== 'admin') throw new HttpError(403, 'Only a parent can change who sees this.');
    const statements: Statement[] = [];
    if (body.caption !== undefined) {
      if (typeof body.caption !== 'string') throw new HttpError(400, 'caption must be text.');
      statements.push(statement('UPDATE media SET caption = ? WHERE id = ?', cleanText(body.caption, MAX_CAPTION) ?? '', row.id));
    }
    if (body.audience !== undefined) {
      if (body.audience !== 'everyone' && body.audience !== 'groups' && body.audience !== 'admins') throw new HttpError(400, 'audience must be everyone, groups or admins.');
      const { audience, groupIds } = await chosenAudience(p, viewer, body);
      statements.push(
        // Choosing, even choosing to leave it with the parents, is the decision it was waiting for.
        statement('UPDATE media SET audience = ?, waiting = 0 WHERE id = ?', audience, row.id),
        statement('DELETE FROM media_groups WHERE media_id = ?', row.id),
        ...groupIds.map((groupId) => statement('INSERT INTO media_groups (media_id, group_id) VALUES (?, ?)', row.id, groupId)),
      );
    }
    if (statements.length === 0) throw new HttpError(400, 'Nothing to change.');
    await p.db.batch(statements);
    const changed = await p.db.first<MediaRow>('SELECT m.* FROM media m WHERE m.id = ?', row.id);
    // Passing something on to more people is news to them. Rewording a caption is not.
    if (body.audience !== undefined && changed!.audience !== row.audience) await announce(p, changed!, viewer);
    return c.json((await present(p, viewer, [changed!]))[0]);
  });

  /** The person who added something can delete it, and so can a parent who can see it. */
  app.delete('/api/media/:mediaId', async (c) => {
    const { row, viewer } = await requireMedia(p, c);
    if (row.member_id !== viewer.id && viewer.role !== 'admin') throw new HttpError(403, 'You can only delete what you added.');
    await p.db.run('UPDATE media SET deleted_at = ? WHERE id = ?', now(), row.id);
    return c.json({ deleted: row.id });
  });
}
