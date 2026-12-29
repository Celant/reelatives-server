import type { Hono } from 'hono';

import { deleteAlbum, type MemberRow, removeMember } from './albums';
import { type Platform, type Statement, statement } from './platform';
import { type AppEnv, HttpError, now } from './util';

interface Membership extends MemberRow {
  album_name: string;
}

/** An album goes with someone when they are its only parent who has joined. */
async function leaving(p: Platform, accountId: string) {
  const rows = await p.db.all<Membership>('SELECT m.*, a.name AS album_name FROM members m JOIN albums a ON a.id = m.album_id WHERE m.account_id = ?', accountId);
  return Promise.all(
    rows.map(async (member) => {
      const others = await p.db.first("SELECT 1 FROM members WHERE album_id = ? AND role = 'admin' AND joined_at IS NOT NULL AND id != ? LIMIT 1", member.album_id, member.id);
      return { member, deletesAlbum: member.role === 'admin' && !others };
    }),
  );
}

export function accountRoutes(app: Hono<AppEnv>, p: Platform) {
  /** What deleting this account would remove, so the app can say so before asking. */
  app.get('/api/account', async (c) => {
    const account = c.var.account;
    const albums = await Promise.all(
      (await leaving(p, account.id)).map(async ({ member, deletesAlbum }) => {
        const media = await p.db.first<{ n: number }>('SELECT COUNT(*) AS n FROM media WHERE album_id = ? AND deleted_at IS NULL', member.album_id);
        const people = await p.db.first<{ n: number }>('SELECT COUNT(*) AS n FROM members WHERE album_id = ? AND joined_at IS NOT NULL', member.album_id);
        return { id: member.album_id, name: member.album_name, role: member.role, deletesAlbum, media: media?.n ?? 0, people: people?.n ?? 0 };
      }),
    );
    // Plans this person took out that the store will go on charging for: deleting an account cannot stop
    // them, only the person can, in their app store account. The app says so before it asks.
    const plans = await p.db.all<{ album_id: string; name: string; store: string }>(
      "SELECT g.album_id, a.name, g.store FROM purchases g JOIN members m ON m.id = g.member_id JOIN albums a ON a.id = g.album_id WHERE m.account_id = ? AND g.kind = 'plan' AND g.expires_at > ?",
      account.id,
      now(),
    );
    // Whoever runs the server is the way back in for everyone else, so they cannot delete themselves here.
    return c.json({ canDelete: !account.isOwner, albums, plans: plans.map((plan) => ({ albumId: plan.album_id, albumName: plan.name, store: plan.store })) });
  });

  /**
   * Deletes the caller's account. They leave every album; what they wrote goes, and what they
   * added stays without their name. An album they were the only parent of is deleted for everyone.
   */
  app.delete('/api/account', async (c) => {
    const account = c.var.account;
    if (account.isOwner) throw new HttpError(403, 'You run this server, so this account can’t be deleted here.');
    const statements: Statement[] = [];
    const deleted: string[] = [];
    for (const { member, deletesAlbum } of await leaving(p, account.id)) {
      if (deletesAlbum) {
        statements.push(...deleteAlbum(member.album_id));
        deleted.push(member.album_id);
      } else {
        statements.push(...(await removeMember(p, member)));
      }
    }
    statements.push(
      statement('DELETE FROM sessions WHERE account_id = ?', account.id),
      statement('DELETE FROM passkeys WHERE account_id = ?', account.id),
      statement('DELETE FROM challenges WHERE account_id = ?', account.id),
      // The row stays as a bare id, because uploads still in other albums point at it.
      statement('UPDATE accounts SET deleted_at = ? WHERE id = ?', now(), account.id),
    );
    await p.db.batch(statements);
    return c.json({ deleted: true, albums: deleted });
  });
}
