import type { Hono } from 'hono';

import { checkDevice } from './device';
import { issueChallenge, spendChallenge } from './passkeys';
import { type Platform, type Statement, statement } from './platform';
import { type Account, type AppEnv, cleanText, type Ctx, HttpError, inviteLink, newId, now, randomToken, readJson, sha256Hex } from './util';

const DAY_MS = 24 * 60 * 60 * 1000;
export const INVITE_LIFETIME_MS = 7 * DAY_MS;
const OWNER_LINK_LIFETIME_MS = DAY_MS;
/** How many guests a review link lets in at once. They are cleared out after a while. */
const MAX_GUESTS = 200;

/**
 * Identifies the caller from the device secret in the Authorization header.
 * The secret is 32 random bytes, so one SHA-256 is enough: there is nothing to brute-force,
 * and no slow password hash to fit inside the Workers CPU limit.
 */
export async function requireAccount(p: Platform, c: Ctx): Promise<Account> {
  const header = c.req.header('authorization') ?? '';
  const secret = header.startsWith('Bearer ') ? header.slice(7) : '';
  if (!secret) throw new HttpError(401, 'Not signed in.');
  const row = await p.db.first<{ id: string; is_owner: number }>(
    'SELECT a.id, a.is_owner FROM sessions s JOIN accounts a ON a.id = s.account_id WHERE s.secret_hash = ? AND a.deleted_at IS NULL',
    await sha256Hex(secret),
  );
  if (!row) throw new HttpError(401, 'Not signed in.');
  return { id: row.id, isOwner: row.is_owner === 1 };
}

export async function createSession(p: Platform, accountId: string, deviceName: unknown): Promise<string> {
  const secret = randomToken(32);
  await p.db.run(
    'INSERT INTO sessions (secret_hash, account_id, device_name, created_at) VALUES (?, ?, ?, ?)',
    await sha256Hex(secret),
    accountId,
    cleanText(deviceName, 80) ?? 'Unknown device',
    now(),
  );
  return secret;
}

/** Creates a single-use link. A member has one live link at a time, so sending again cancels the last. */
export async function mintInvite(p: Platform, kind: 'owner' | 'member', memberId: string | null, lifetimeMs = INVITE_LIFETIME_MS): Promise<string> {
  const token = randomToken(16);
  await p.db.batch([
    memberId
      ? statement('DELETE FROM invites WHERE member_id = ? AND used_at IS NULL', memberId)
      : statement("DELETE FROM invites WHERE kind = 'owner' AND used_at IS NULL"),
    statement(
      'INSERT INTO invites (token_hash, kind, member_id, created_at, expires_at) VALUES (?, ?, ?, ?, ?)',
      await sha256Hex(token),
      kind,
      memberId,
      now(),
      now() + lifetimeMs,
    ),
  ]);
  return token;
}

export const mintOwnerLink = (p: Platform) => mintInvite(p, 'owner', null, OWNER_LINK_LIFETIME_MS);

export async function ownerExists(p: Platform): Promise<boolean> {
  return (await p.db.first('SELECT 1 FROM accounts WHERE is_owner = 1 LIMIT 1')) !== null;
}

interface InviteRow {
  kind: 'owner' | 'member';
  expires_at: number;
  used_at: number | null;
  member_id: string | null;
  member_name: string | null;
  account_id: string | null;
  album_id: string | null;
  album_name: string | null;
  house_rules: string | null;
  invited_by: string | null;
}

async function findInvite(p: Platform, token: string): Promise<InviteRow> {
  const row = await p.db.first<InviteRow>(
    `SELECT i.kind, i.expires_at, i.used_at, i.member_id, m.name AS member_name, m.account_id, m.album_id,
            a.name AS album_name, a.house_rules, inviter.name AS invited_by
     FROM invites i
     LEFT JOIN members m ON m.id = i.member_id
     LEFT JOIN albums a ON a.id = m.album_id
     LEFT JOIN members inviter ON inviter.id = m.invited_by
     WHERE i.token_hash = ?`,
    await sha256Hex(token),
  );
  if (!row) throw new HttpError(404, 'This invite is not valid.');
  if (row.used_at) throw new HttpError(410, 'This invite has already been used.');
  if (row.expires_at < now()) throw new HttpError(410, 'This invite has expired.');
  return row;
}

/** For routes meant for whoever runs the server, from the command line. */
export async function requireAdminToken(p: Platform, c: Ctx): Promise<void> {
  if (!p.config.adminToken) throw new HttpError(503, 'ADMIN_TOKEN is not configured on this server.');
  const supplied = c.req.header('x-admin-token') ?? '';
  if ((await sha256Hex(supplied)) !== (await sha256Hex(p.config.adminToken))) throw new HttpError(403, 'Wrong admin token.');
}

/** A standing link for app store reviewers, if that is what this token is. */
async function findReviewLink(p: Platform, token: string) {
  return p.db.first<{ album_id: string; album_name: string; house_rules: string }>(
    'SELECT r.album_id, a.name AS album_name, a.house_rules FROM review_links r JOIN albums a ON a.id = r.album_id WHERE r.token_hash = ?',
    await sha256Hex(token),
  );
}

/**
 * Keeps an open server from being filled by one person or one script: a limit per network
 * address, and a limit for the whole server that acts as a fuse.
 */
async function allowSignup(p: Platform, c: Ctx): Promise<Statement> {
  // Only an address the platform vouches for is counted. A header anyone can set would be no limit at all.
  const address = c.req.header('cf-connecting-ip') ?? '';
  const hash = address ? await sha256Hex(`signup\n${address}`) : '';
  const since = now() - DAY_MS;
  const total = (await p.db.first<{ n: number }>('SELECT COUNT(*) AS n FROM signups WHERE created_at > ?', since))?.n ?? 0;
  if (total >= p.config.signupsPerDay) throw new HttpError(503, 'Too many people are signing up right now. Try again tomorrow.');
  if (hash) {
    const mine = (await p.db.first<{ n: number }>('SELECT COUNT(*) AS n FROM signups WHERE address_hash = ? AND created_at > ?', hash, since))?.n ?? 0;
    if (mine >= p.config.signupsPerAddress) throw new HttpError(403, 'Too many albums have been started from this network today. Try again tomorrow.');
  }
  return statement('INSERT INTO signups (address_hash, created_at) VALUES (?, ?)', hash, now());
}

export function authRoutes(app: Hono<AppEnv>, p: Platform) {
  /** Lets the link page and the app say who is inviting whom before anything is joined. */
  app.get('/api/invites/:token', async (c) => {
    c.header('access-control-allow-origin', '*');
    const review = await findReviewLink(p, c.req.param('token'));
    if (review) {
      return c.json({ kind: 'member', serverName: p.config.serverName, albumId: review.album_id, albumName: review.album_name, invitedBy: null, memberName: null, houseRules: review.house_rules, returning: false });
    }
    const invite = await findInvite(p, c.req.param('token'));
    if (invite.kind === 'owner') {
      return c.json({ kind: 'owner', serverName: p.config.serverName, returning: await ownerExists(p) });
    }
    return c.json({
      kind: 'member',
      serverName: p.config.serverName,
      albumId: invite.album_id,
      albumName: invite.album_name,
      invitedBy: invite.invited_by,
      memberName: invite.member_name,
      houseRules: invite.house_rules,
      // True when this link signs an existing member back in, rather than joining for the first time.
      returning: invite.account_id !== null,
    });
  });

  app.post('/api/join', async (c) => {
    const body = await readJson<{ token?: unknown; name?: unknown; deviceName?: unknown }>(c);
    if (typeof body.token !== 'string' || !body.token) throw new HttpError(400, 'token is required.');

    // A review link is never used up: each person who opens it joins as a guest of their own.
    const review = await findReviewLink(p, body.token);
    if (review) {
      const guests = await p.db.first<{ n: number }>('SELECT COUNT(*) AS n FROM members WHERE album_id = ? AND guest = 1', review.album_id);
      if ((guests?.n ?? 0) >= MAX_GUESTS) throw new HttpError(403, 'This link is busy. Try again later.');
      const accountId = newId();
      await p.db.batch([
        statement('INSERT INTO accounts (id, is_owner, created_at) VALUES (?, 0, ?)', accountId, now()),
        statement(
          "INSERT INTO members (id, album_id, account_id, name, role, can_upload, can_comment, device_name, created_at, joined_at, guest) VALUES (?, ?, ?, ?, 'member', 1, 1, ?, ?, ?, 1)",
          newId(),
          review.album_id,
          accountId,
          cleanText(body.name, 40) ?? 'Guest',
          cleanText(body.deviceName, 80),
          now(),
          now(),
        ),
      ]);
      return c.json({ accountId, secret: await createSession(p, accountId, body.deviceName), albumId: review.album_id }, 201);
    }

    const invite = await findInvite(p, body.token);

    const joining = invite.kind === 'member' && invite.account_id === null;
    const name = joining ? (invite.member_name ?? cleanText(body.name, 40)) : null;
    if (joining && !name) throw new HttpError(400, 'Choose a name to join.');

    // Claim the invite first, and only if it is still unused, so two devices cannot both win.
    const claimed = await p.db.run('UPDATE invites SET used_at = ? WHERE token_hash = ? AND used_at IS NULL', now(), await sha256Hex(body.token));
    if (claimed !== 1) throw new HttpError(410, 'This invite has already been used.');

    let accountId: string;
    if (invite.kind === 'owner') {
      const owner = await p.db.first<{ id: string }>('SELECT id FROM accounts WHERE is_owner = 1 LIMIT 1');
      accountId = owner?.id ?? newId();
      if (!owner) await p.db.run('INSERT INTO accounts (id, is_owner, created_at) VALUES (?, 1, ?)', accountId, now());
    } else if (invite.account_id) {
      accountId = invite.account_id;
    } else {
      accountId = newId();
      await p.db.batch([
        statement('INSERT INTO accounts (id, is_owner, created_at) VALUES (?, 0, ?)', accountId, now()),
        statement('UPDATE members SET account_id = ?, name = ?, joined_at = ? WHERE id = ?', accountId, name, now(), invite.member_id),
      ]);
    }
    if (invite.member_id) {
      await p.db.run('UPDATE members SET device_name = ? WHERE id = ?', cleanText(body.deviceName, 80), invite.member_id);
    }

    const secret = await createSession(p, accountId, body.deviceName);
    return c.json({ accountId, secret, albumId: invite.album_id }, 201);
  });

  /** On a server that is open to the public, anyone may start an account and then an album. */
  /** A one-time value for the phone to have vouched for, when the server checks phones before sign-up. */
  app.post('/api/signup/challenge', async (c) => {
    if (!p.config.openSignup || !p.config.deviceCheck) throw new HttpError(404, 'Not found.');
    return c.json(await issueChallenge(p, null), 201);
  });

  app.post('/api/signup', async (c) => {
    if (!p.config.openSignup) throw new HttpError(403, 'This server is not open for new albums.');
    const body = await readJson<{ deviceName?: unknown; acceptedTerms?: unknown; device?: unknown; challengeId?: unknown }>(c);
    if (body.acceptedTerms !== true) throw new HttpError(400, 'Agree to the terms to continue.');
    if (p.config.deviceCheck) {
      // A challenge is spent whether or not the proof holds, so one proof can never be tried twice.
      const nonce = typeof body.challengeId === 'string' ? (await spendChallenge(p, body.challengeId).catch(() => null))?.nonce ?? null : null;
      await checkDevice(p, body.device, nonce);
    }
    const counted = await allowSignup(p, c);
    const accountId = newId();
    await p.db.batch([statement('INSERT INTO accounts (id, is_owner, created_at, terms_at) VALUES (?, 0, ?, ?)', accountId, now(), now()), counted]);
    return c.json({ accountId, secret: await createSession(p, accountId, body.deviceName), albumId: null }, 201);
  });

  /** For whoever runs the server: a link that sets up the owner, or signs a locked-out owner back in. */
  app.post('/api/admin/owner-link', async (c) => {
    await requireAdminToken(p, c);
    return c.json({ link: inviteLink(p, c, await mintOwnerLink(p)) }, 201);
  });
}
