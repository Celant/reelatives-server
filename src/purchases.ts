import type { Hono } from 'hono';

import { type MemberRow, requireMember, usage } from './albums';
import type { Platform } from './platform';
import { notify } from './push';
import { planExpiry, settleGift, type Store, verifyPurchase } from './stores';
import { type AppEnv, HttpError, newId, now, readJson } from './util';

const DAY_MS = 24 * 60 * 60 * 1000;
const GIFT_MS = 365 * DAY_MS;
/** How often the store is asked again about a plan that looks to have run out. */
const RECHECK_MS = 10 * 60 * 1000;
/** A plan the store has not renewed for this long is not asked about any more. */
const GIVE_UP_MS = 60 * DAY_MS;
/** Parents are told this long before paid time that will not renew itself runs out. */
const WARN_MS = 30 * DAY_MS;

interface PurchaseRow {
  id: string;
  album_id: string;
  member_id: string | null;
  store: Store;
  kind: 'plan' | 'gift';
  product: string;
  store_ref: string;
  named: number;
  expires_at: number | null;
  checked_at: number;
  created_at: number;
}

const parents = async (p: Platform, albumId: string) => (await p.db.all<{ id: string }>("SELECT id FROM members WHERE album_id = ? AND role = 'admin' AND account_id IS NOT NULL", albumId)).map((row) => row.id);

/** When the album's plans run out, taking the latest. Null if it has none. */
export const planUntil = async (p: Platform, albumId: string) => (await p.db.first<{ at: number | null }>("SELECT MAX(expires_at) AS at FROM purchases WHERE album_id = ? AND kind = 'plan'", albumId))?.at ?? null;

/**
 * Asks the store again about plans that look to have just run out: it will usually have renewed
 * them. Called when a parent opens the album and by the hourly housekeeping, so an album stays
 * paid without the server needing to be told by the store. Never throws.
 */
export async function recheckPlans(p: Platform, albumId?: string): Promise<void> {
  if (!p.config.purchases) return;
  try {
    const due = await p.db.all<PurchaseRow>(
      `SELECT * FROM purchases WHERE kind = 'plan' AND expires_at < ? AND expires_at > ? AND checked_at < ? ${albumId ? 'AND album_id = ?' : ''} ORDER BY checked_at LIMIT 20`,
      now() + (albumId ? 0 : 60 * 60 * 1000),
      now() - GIVE_UP_MS,
      now() - RECHECK_MS,
      ...(albumId ? [albumId] : []),
    );
    for (const row of due) {
      const expiresAt = await planExpiry(p, row.store, row.store_ref).catch(() => undefined);
      // undefined: the store could not be reached, so nothing is learned and it is tried again later.
      if (expiresAt === undefined) continue;
      await p.db.run('UPDATE purchases SET expires_at = ?, checked_at = ? WHERE id = ?', expiresAt ?? row.expires_at, now(), row.id);
      if (expiresAt !== null && expiresAt > now()) await p.db.run('UPDATE albums SET paid_notice = 0 WHERE id = ?', row.album_id);
    }
  } catch (error) {
    console.error('Could not recheck plans:', error);
  }
}

/**
 * Tells parents when paid time is about to run out and when it has. A plan the store is renewing
 * gets neither: there is nothing for anyone to do. Never throws.
 */
export async function sendPaidNotices(p: Platform): Promise<void> {
  if (!p.config.purchases) return;
  try {
    const albums = await p.db.all<{ id: string; name: string; paid_notice: number; until: number; plan_until: number | null }>(
      `SELECT * FROM (
         SELECT a.id, a.name, a.paid_notice, (SELECT MAX(expires_at) FROM purchases WHERE album_id = a.id AND kind = 'plan') AS plan_until,
           MAX(COALESCE(a.paid_until, 0), COALESCE((SELECT MAX(expires_at) FROM purchases WHERE album_id = a.id AND kind = 'plan'), 0)) AS until
         FROM albums a WHERE a.paid_notice < 2)
       WHERE until > ? AND until < ? LIMIT 50`,
      now() - 2 * DAY_MS,
      now() + WARN_MS,
    );
    for (const album of albums) {
      const ended = album.until <= now();
      // While a plan is the thing keeping the album paid, the store is expected to renew it.
      if (!ended && (album.plan_until ?? 0) >= album.until) continue;
      if (!ended && album.paid_notice >= 1) continue;
      await p.db.run('UPDATE albums SET paid_notice = ? WHERE id = ?', ended ? 2 : 1, album.id);
      await notify(p, await parents(p, album.id), 'plan', {
        title: album.name,
        body: ended ? 'The paid time has ended. Nothing has been deleted.' : 'The paid time ends in a month. Nothing will be deleted.',
        url: `/album/${album.id}/more-video`,
      });
    }
  } catch (error) {
    console.error('Could not send paid-time notices:', error);
  }
}

/** Gifts given lately, for the parents' Recent. The giver is named only if they asked to be. */
export async function recentGifts(p: Platform, viewer: MemberRow, since: number) {
  if (viewer.role !== 'admin') return [];
  const rows = await p.db.all<{ created_at: number; expires_at: number | null; named: number; member_id: string | null; name: string | null }>(
    "SELECT g.created_at, g.expires_at, g.named, g.member_id, m.name FROM purchases g LEFT JOIN members m ON m.id = g.member_id WHERE g.album_id = ? AND g.kind = 'gift' AND g.created_at > ? ORDER BY g.created_at DESC LIMIT 20",
    viewer.album_id,
    since,
  );
  return rows.map((row) => ({ type: 'gift', at: row.created_at, by: row.named === 1 && row.member_id && row.member_id !== viewer.id ? { id: row.member_id, name: row.name } : null, mine: row.member_id === viewer.id, until: row.expires_at }));
}

export function purchaseRoutes(app: Hono<AppEnv>, p: Platform) {
  /**
   * Records something bought in the app: a plan, which only a parent can take out, or a year given
   * as a present, which anyone in the album can. The app sends what the store handed it; the store
   * is asked what that really is. Safe to send again, which the app does until it gets an answer.
   */
  app.post('/api/albums/:albumId/purchases', async (c) => {
    const config = p.config.purchases;
    if (!config) throw new HttpError(404, 'Not found.');
    const member = await requireMember(p, c, c.req.param('albumId'));
    const body = await readJson<{ store?: unknown; product?: unknown; ref?: unknown; named?: unknown }>(c);
    const store = body.store === 'apple' || body.store === 'google' || body.store === 'test' ? body.store : null;
    const product = typeof body.product === 'string' ? body.product : '';
    const kind = product === config.gift ? 'gift' : product === config.monthly || product === config.yearly ? 'plan' : null;
    if (!store || !kind || typeof body.ref !== 'string' || !body.ref) throw new HttpError(400, 'Send the store, the product and the reference the store gave for the purchase.');
    if (member.guest === 1) throw new HttpError(403, 'A guest cannot pay for an album.');
    if (kind === 'plan' && member.role !== 'admin') throw new HttpError(403, 'Only a parent can take out a plan. Anyone can give the album a year.');

    const bought = await verifyPurchase(p, store, product, body.ref, kind === 'plan');
    if (bought.product !== product) throw new HttpError(400, 'The app store does not recognise this purchase.');
    // The app names the album when it pays. A purchase made for one album cannot be spent on another.
    if (bought.albumId && bought.albumId !== member.album_id.toLowerCase()) throw new HttpError(409, 'This purchase was made for a different album.');

    const known = await p.db.first<PurchaseRow>('SELECT * FROM purchases WHERE store = ? AND store_ref IN (?, ?)', store, bought.ref, bought.replaces ?? bought.ref);
    if (known && known.album_id !== member.album_id) throw new HttpError(409, 'This purchase has already been used for a different album.');

    if (kind === 'plan') {
      if (known) await p.db.run('UPDATE purchases SET store_ref = ?, product = ?, expires_at = ?, checked_at = ? WHERE id = ?', bought.ref, product, bought.expiresAt, now(), known.id);
      else {
        await p.db.run(
          "INSERT INTO purchases (id, album_id, member_id, store, kind, product, store_ref, named, expires_at, checked_at, created_at) VALUES (?, ?, ?, ?, 'plan', ?, ?, 0, ?, ?, ?)",
          newId(),
          member.album_id,
          member.id,
          store,
          product,
          bought.ref,
          bought.expiresAt,
          now(),
          now(),
        );
      }
      if ((bought.expiresAt ?? 0) > now()) await p.db.run('UPDATE albums SET paid_notice = 0 WHERE id = ?', member.album_id);
    } else if (!known) {
      // A year on top of whatever paid time the album already has, from a plan or from earlier gifts.
      const album = await p.db.first<{ name: string; paid_until: number | null }>('SELECT name, paid_until FROM albums WHERE id = ?', member.album_id);
      const until = Math.max(now(), album?.paid_until ?? 0, (await planUntil(p, member.album_id)) ?? 0) + GIFT_MS;
      await p.db.batch([
        {
          sql: "INSERT INTO purchases (id, album_id, member_id, store, kind, product, store_ref, named, expires_at, checked_at, created_at) VALUES (?, ?, ?, ?, 'gift', ?, ?, ?, ?, ?, ?)",
          params: [newId(), member.album_id, member.id, store, product, bought.ref, body.named === true ? 1 : 0, until, now(), now()],
        },
        { sql: 'UPDATE albums SET paid_until = ?, paid_notice = 0 WHERE id = ?', params: [until, member.album_id] },
      ]);
      await settleGift(p, store, product, bought.ref);
      const others = (await parents(p, member.album_id)).filter((id) => id !== member.id);
      // As with every notification, the text says only that there is something to see.
      await notify(p, others, 'plan', { title: album?.name ?? 'Reelatives', body: 'Someone has given the album a year.', url: `/album/${member.album_id}/recent` });
    }

    const room = await usage(p, member.album_id);
    // Only a parent is shown what the album holds.
    return c.json(member.role === 'admin' ? { ok: true, usage: room } : { ok: true, paidUntil: room.paidUntil }, known ? 200 : 201);
  });
}
