import type { Hono } from 'hono';

import { type MemberRow, requireMember } from './albums';
import type { Platform } from './platform';
import { recentGifts } from './purchases';
import { visibleComment, visiblePerson } from './social';
import { type AppEnv, type Ctx, HttpError, now } from './util';

const WINDOW_MS = 30 * 24 * 60 * 60 * 1000;
/** Photos one person adds within this long of each other count as one batch. */
const BATCH_GAP_MS = 12 * 60 * 60 * 1000;
const MAX_ROWS = 200;
const MAX_ENTRIES = 100;
const STRIP = 4;
const BATCH_IDS = 30;
const QUOTE = 140;
/** D1 allows 100 bound values in one query. */
const CHUNK = 80;

interface Row {
  id: string;
  album_id: string;
  member_id: string | null;
  created_at: number;
}
type Presented = { id: string; addedBy: { id: string; name: string | null } | null };

export interface MediaHelpers<R extends Row, P extends Presented> {
  visibleTo: (viewer: MemberRow) => { sql: string; params: (string | number)[] };
  present: (p: Platform, viewer: MemberRow, rows: R[]) => Promise<P[]>;
  requireMedia: (p: Platform, c: Ctx) => Promise<{ row: R; viewer: MemberRow }>;
}

export const seenByOn = async (p: Platform, albumId: string) => (await p.db.first<{ seen_by: number }>('SELECT seen_by FROM albums WHERE id = ?', albumId))?.seen_by === 1;

/** How many people have seen each item, counting only people this viewer can see. */
export async function seenCounts(p: Platform, viewer: MemberRow, mediaIds: string[]): Promise<Map<string, number>> {
  const counts = new Map<string, number>();
  const person = visiblePerson(viewer, 'v.member_id');
  for (let start = 0; start < mediaIds.length; start += CHUNK) {
    const ids = mediaIds.slice(start, start + CHUNK);
    const rows = await p.db.all<{ media_id: string; n: number }>(
      `SELECT v.media_id, COUNT(*) AS n FROM media_views v WHERE v.media_id IN (${ids.map(() => '?').join(',')}) AND ${person.sql} GROUP BY v.media_id`,
      ...ids,
      ...person.params,
    );
    for (const row of rows) counts.set(row.media_id, row.n);
  }
  return counts;
}

export function recentRoutes<R extends Row, P extends Presented>(app: Hono<AppEnv>, p: Platform, media: MediaHelpers<R, P>) {
  /**
   * What has happened lately that concerns this person: new photos they can see, comments and
   * reactions on what they added, and replies to them. Everything passes the same photo rule and
   * people rule as the rest of the app, so nothing here names anyone they could not otherwise see.
   */
  app.get('/api/albums/:albumId/recent', async (c) => {
    const viewer = await requireMember(p, c, c.req.param('albumId'));
    const since = now() - WINDOW_MS;
    const rule = media.visibleTo(viewer);
    const entries: { type: string; at: number }[] = [];

    // New photos, one entry per person per burst. What is waiting for the parents has its own place.
    const added = await p.db.all<R>(
      `SELECT m.* FROM media m WHERE ${rule.sql} AND m.created_at > ? AND (m.member_id IS NULL OR m.member_id != ?) AND m.waiting = 0 ORDER BY m.created_at DESC LIMIT ?`,
      ...rule.params,
      since,
      viewer.id,
      MAX_ROWS,
    );
    const shown = await media.present(p, viewer, added);
    const batches: { key: string; at: number; oldest: number; items: P[] }[] = [];
    shown.forEach((item, index) => {
      // People whose name this viewer cannot see share one batch, so their number is not given away.
      const key = item.addedBy?.id ?? '';
      const open = batches.find((batch) => batch.key === key && batch.oldest - added[index].created_at < BATCH_GAP_MS);
      if (open) {
        open.items.push(item);
        open.oldest = added[index].created_at;
      } else batches.push({ key, at: added[index].created_at, oldest: added[index].created_at, items: [item] });
    });
    for (const batch of batches) {
      entries.push({ type: 'added', at: batch.at, by: batch.items[0].addedBy, count: batch.items.length, items: batch.items.slice(0, STRIP), ids: batch.items.slice(0, BATCH_IDS).map((item) => item.id) } as never);
    }

    // Comments on what this person added, and replies to what they wrote.
    const comment = visibleComment(viewer);
    const comments = await p.db.all<{ id: string; media_id: string; member_id: string; parent_id: string | null; body: string; created_at: number; name: string | null; mine: number }>(
      `SELECT c.id, c.media_id, c.member_id, c.parent_id, c.body, c.created_at, w.name,
              EXISTS (SELECT 1 FROM comments mine WHERE mine.id = c.parent_id AND mine.member_id = ?) AS mine
       FROM comments c JOIN media m ON m.id = c.media_id JOIN members w ON w.id = c.member_id
       WHERE ${rule.sql} AND c.created_at > ? AND c.member_id != ? AND ${comment.sql}
         AND (m.member_id = ? OR EXISTS (SELECT 1 FROM comments mine WHERE mine.id = c.parent_id AND mine.member_id = ?))
       ORDER BY c.created_at DESC LIMIT ?`,
      viewer.id,
      ...rule.params,
      since,
      viewer.id,
      ...comment.params,
      viewer.id,
      viewer.id,
      MAX_ROWS,
    );

    // Reactions to what this person added, one entry per photo.
    const person = visiblePerson(viewer, 'r.member_id');
    const reactions = await p.db.all<{ media_id: string; member_id: string; emoji: string; created_at: number; name: string | null }>(
      `SELECT r.media_id, r.member_id, r.emoji, r.created_at, w.name FROM reactions r JOIN media m ON m.id = r.media_id JOIN members w ON w.id = r.member_id
       WHERE ${rule.sql} AND m.member_id = ? AND r.member_id != ? AND r.created_at > ? AND ${person.sql} ORDER BY r.created_at DESC LIMIT ?`,
      ...rule.params,
      viewer.id,
      viewer.id,
      since,
      ...person.params,
      MAX_ROWS,
    );

    // The photos those comments and reactions are on, fetched once.
    const wanted = [...new Set([...comments.map((row) => row.media_id), ...reactions.map((row) => row.media_id)])];
    const about = new Map<string, P>();
    for (let start = 0; start < wanted.length; start += CHUNK) {
      const ids = wanted.slice(start, start + CHUNK);
      const rows = await p.db.all<R>(`SELECT m.* FROM media m WHERE m.id IN (${ids.map(() => '?').join(',')})`, ...ids);
      for (const item of await media.present(p, viewer, rows)) about.set(item.id, item);
    }
    for (const row of comments) {
      entries.push({ type: row.mine === 1 ? 'reply' : 'comment', at: row.created_at, by: { id: row.member_id, name: row.name }, body: row.body.length > QUOTE ? `${row.body.slice(0, QUOTE)}…` : row.body, media: about.get(row.media_id) } as never);
    }
    const hearts = new Map<string, typeof reactions>();
    for (const row of reactions) hearts.set(row.media_id, [...(hearts.get(row.media_id) ?? []), row]);
    for (const [mediaId, rows] of hearts) {
      entries.push({ type: 'reaction', at: rows[0].created_at, by: { id: rows[0].member_id, name: rows[0].name }, others: rows.length - 1, emoji: rows[0].emoji, media: about.get(mediaId) } as never);
    }

    // Parents also see who has arrived.
    if (viewer.role === 'admin') {
      const joined = await p.db.all<{ id: string; name: string | null; joined_at: number }>(
        'SELECT id, name, joined_at FROM members WHERE album_id = ? AND id != ? AND joined_at > ? ORDER BY joined_at DESC LIMIT ?',
        viewer.album_id,
        viewer.id,
        since,
        MAX_ROWS,
      );
      for (const row of joined) entries.push({ type: 'joined', at: row.joined_at, by: { id: row.id, name: row.name } } as never);
    }

    // And a year someone has given the album.
    entries.push(...(await recentGifts(p, viewer, since)));

    entries.sort((a, b) => b.at - a.at);
    const seen = await p.db.first<{ recent_seen_at: number | null }>('SELECT recent_seen_at FROM members WHERE id = ?', viewer.id);
    return c.json({ entries: entries.slice(0, MAX_ENTRIES), seenAt: seen?.recent_seen_at ?? 0 });
  });

  /** Opening Recent clears its dot. */
  app.post('/api/albums/:albumId/recent/seen', async (c) => {
    const viewer = await requireMember(p, c, c.req.param('albumId'));
    await p.db.run('UPDATE members SET recent_seen_at = ? WHERE id = ?', now(), viewer.id);
    return c.json({ seenAt: now() });
  });

  /** Called when someone opens a photo full screen. Their own photos do not count, and nothing is kept if the album has this off. */
  app.post('/api/media/:mediaId/seen', async (c) => {
    const { row, viewer } = await media.requireMedia(p, c);
    if (row.member_id !== viewer.id && (await seenByOn(p, row.album_id))) {
      await p.db.run('INSERT INTO media_views (media_id, member_id, seen_at) VALUES (?, ?, ?) ON CONFLICT (media_id, member_id) DO NOTHING', row.id, viewer.id, now());
    }
    return c.json({ ok: true });
  });

  /** Who has seen a photo: for parents, and for whoever added it, less anyone they are kept apart from. */
  app.get('/api/media/:mediaId/seen', async (c) => {
    const { row, viewer } = await media.requireMedia(p, c);
    if (viewer.role !== 'admin' && row.member_id !== viewer.id) throw new HttpError(403, 'Only a parent or the person who added this can see who has seen it.');
    if (!(await seenByOn(p, row.album_id))) return c.json({ people: [] });
    const person = visiblePerson(viewer, 'v.member_id');
    const people = await p.db.all<{ id: string; name: string | null; seen_at: number }>(
      `SELECT w.id, w.name, v.seen_at FROM media_views v JOIN members w ON w.id = v.member_id WHERE v.media_id = ? AND ${person.sql} ORDER BY v.seen_at DESC`,
      row.id,
      ...person.params,
    );
    return c.json({ people: people.map((entry) => ({ id: entry.id, name: entry.name, seenAt: entry.seen_at })) });
  });
}
