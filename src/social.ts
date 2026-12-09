import type { Hono } from 'hono';

import type { MemberRow } from './albums';
import { type Platform, statement } from './platform';
import { notify } from './push';
import { type AppEnv, cleanText, type Ctx, HttpError, newId, now, readJson } from './util';

const MAX_COMMENT = 1000;
/** The reactions the app offers. A fixed list keeps arbitrary text out of a field shown beside names. */
export const REACTIONS = ['❤️', '😂', '😍', '😮', '😢', '👏'];
/** D1 allows 100 bound values in one query. */
const CHUNK = 80;

type Params = (string | number)[];
type FindMedia = (p: Platform, c: Ctx) => Promise<{ row: { id: string; album_id: string; member_id: string | null; kind: string }; viewer: MemberRow }>;
/** Whether a member can see an item, by the photo rule. */
type CanSee = (p: Platform, member: MemberRow, mediaId: string) => Promise<boolean>;

interface CommentRow {
  id: string;
  media_id: string;
  member_id: string;
  parent_id: string | null;
  body: string;
  created_at: number;
}

/**
 * The people rule, as a SQL condition on a column holding a member id: everyone can see everyone,
 * except the people a parent has chosen to keep them apart from. Parents see everyone and are
 * seen by everyone.
 */
export function visiblePerson(viewer: MemberRow, column: string): { sql: string; params: Params } {
  // Anyone, a parent included, can also hide a person from their own view.
  const shown = `(${column} IS NULL OR ${column} NOT IN (SELECT target_id FROM hidden WHERE member_id = ? AND kind = 'person'))`;
  if (viewer.role === 'admin') return { sql: shown, params: [viewer.id] };
  return {
    sql: `((${column} IN (SELECT id FROM members WHERE album_id = ? AND role = 'admin')
      OR ${column} NOT IN (
        SELECT theirs.member_id FROM keep_apart_sides mine
        JOIN keep_apart_sides theirs ON theirs.rule_id = mine.rule_id AND theirs.side != mine.side
        WHERE mine.member_id = ?)) AND ${shown})`,
    params: [viewer.album_id, viewer.id, viewer.id],
  };
}

/**
 * Which comments (`comments c`) a viewer can read: those written by someone they can see, and a
 * reply only if they can also see who it answers, so nobody reads half a conversation. Comments
 * that fail this are simply absent: no placeholder, and they are left out of every count.
 */
export function visibleComment(viewer: MemberRow): { sql: string; params: Params } {
  const author = visiblePerson(viewer, 'c.member_id');
  const parent = visiblePerson(viewer, 'pc.member_id');
  return {
    // A comment the viewer has reported is gone for them, whatever is decided about it.
    sql: `${author.sql} AND (c.parent_id IS NULL OR EXISTS (SELECT 1 FROM comments pc WHERE pc.id = c.parent_id AND ${parent.sql}))
      AND c.id NOT IN (SELECT target_id FROM hidden WHERE member_id = ? AND kind = 'comment')`,
    params: [...author.params, ...parent.params, viewer.id],
  };
}

export interface SocialCounts {
  comments: number;
  reactions: number;
  myReaction: string | null;
}

/** Comment and reaction counts for a page of the timeline, counting only what this viewer can see. */
export async function socialCounts(p: Platform, viewer: MemberRow, mediaIds: string[]): Promise<Map<string, SocialCounts>> {
  const counts = new Map<string, SocialCounts>(mediaIds.map((id) => [id, { comments: 0, reactions: 0, myReaction: null }]));
  const comment = visibleComment(viewer);
  const person = visiblePerson(viewer, 'r.member_id');
  for (let start = 0; start < mediaIds.length; start += CHUNK) {
    const ids = mediaIds.slice(start, start + CHUNK);
    const marks = ids.map(() => '?').join(',');
    const comments = await p.db.all<{ media_id: string; n: number }>(
      `SELECT c.media_id, COUNT(*) AS n FROM comments c WHERE c.media_id IN (${marks}) AND ${comment.sql} GROUP BY c.media_id`,
      ...ids,
      ...comment.params,
    );
    for (const row of comments) counts.get(row.media_id)!.comments = row.n;
    const reactions = await p.db.all<{ media_id: string; n: number }>(
      `SELECT r.media_id, COUNT(*) AS n FROM reactions r WHERE r.media_id IN (${marks}) AND ${person.sql} GROUP BY r.media_id`,
      ...ids,
      ...person.params,
    );
    for (const row of reactions) counts.get(row.media_id)!.reactions = row.n;
    const own = await p.db.all<{ media_id: string; emoji: string }>(`SELECT media_id, emoji FROM reactions WHERE member_id = ? AND media_id IN (${marks})`, viewer.id, ...ids);
    for (const row of own) counts.get(row.media_id)!.myReaction = row.emoji;
  }
  return counts;
}

/** Everything a removed member wrote goes with them, including the replies to their comments. */
export const forgetMember = (memberId: string) => [
  statement('DELETE FROM comments WHERE parent_id IN (SELECT id FROM comments WHERE member_id = ?)', memberId),
  statement('DELETE FROM comments WHERE member_id = ?', memberId),
  statement('DELETE FROM reactions WHERE member_id = ?', memberId),
  statement('DELETE FROM media_views WHERE member_id = ?', memberId),
  statement("DELETE FROM hidden WHERE member_id = ? OR (kind = 'person' AND target_id = ?)", memberId, memberId),
  statement('UPDATE reports SET reporter_id = NULL WHERE reporter_id = ?', memberId),
];

/** Run before a photo's own row is deleted for good. */
export const forgetMedia = (mediaId: string) => [
  statement('DELETE FROM comments WHERE media_id = ? AND parent_id IS NOT NULL', mediaId),
  statement('DELETE FROM comments WHERE media_id = ?', mediaId),
  statement('DELETE FROM reactions WHERE media_id = ?', mediaId),
  statement('DELETE FROM media_views WHERE media_id = ?', mediaId),
  statement("DELETE FROM hidden WHERE kind = 'media' AND target_id = ?", mediaId),
  statement('DELETE FROM reports WHERE media_id = ?', mediaId),
];

export function socialRoutes(app: Hono<AppEnv>, p: Platform, findMedia: FindMedia, canSee: CanSee) {
  /**
   * Tells whoever a comment is for: the person it answers, or else whoever added the photo. Only
   * if they can see both the writer and the photo, since otherwise the comment does not exist for them.
   */
  const tell = async (media: { id: string; album_id: string; member_id: string | null; kind: string }, writer: MemberRow, parentId: string | null) => {
    const parent = parentId ? await p.db.first<{ member_id: string }>('SELECT member_id FROM comments WHERE id = ?', parentId) : null;
    const toId = parent ? parent.member_id : media.member_id;
    if (!toId || toId === writer.id) return;
    const to = await p.db.first<MemberRow>('SELECT * FROM members WHERE id = ?', toId);
    if (!to || !(await canSee(p, to, media.id))) return;
    const rule = visiblePerson(to, 'w.id');
    if (!(await p.db.first(`SELECT 1 FROM members w WHERE w.id = ? AND ${rule.sql}`, writer.id, ...rule.params))) return;
    const album = await p.db.first<{ name: string }>('SELECT name FROM albums WHERE id = ?', media.album_id);
    const who = writer.name ?? 'Someone';
    await notify(p, [to.id], 'comment', {
      title: album?.name ?? 'Reelatives',
      body: parent ? `${who} replied to you.` : `${who} commented on your ${media.kind === 'video' ? 'video' : 'photo'}.`,
      url: `/album/${media.album_id}/media/${media.id}`,
    });
  };

  const names = async (ids: string[]) => {
    const found = new Map<string, string | null>();
    const unique = [...new Set(ids)];
    for (let start = 0; start < unique.length; start += CHUNK) {
      const chunk = unique.slice(start, start + CHUNK);
      const rows = await p.db.all<{ id: string; name: string | null }>(`SELECT id, name FROM members WHERE id IN (${chunk.map(() => '?').join(',')})`, ...chunk);
      for (const row of rows) found.set(row.id, row.name);
    }
    return found;
  };

  const presentComment = (viewer: MemberRow, row: CommentRow, name: string | null) => ({
    id: row.id,
    parentId: row.parent_id,
    body: row.body,
    createdAt: row.created_at,
    by: { id: row.member_id, name },
    mine: row.member_id === viewer.id,
    canDelete: row.member_id === viewer.id || viewer.role === 'admin',
  });

  /** The comments and reactions on one photo, as far as this viewer can see them. */
  app.get('/api/media/:mediaId/activity', async (c) => {
    const { row: media, viewer } = await findMedia(p, c);
    const rule = visibleComment(viewer);
    const comments = await p.db.all<CommentRow>(`SELECT c.* FROM comments c WHERE c.media_id = ? AND ${rule.sql} ORDER BY c.created_at, c.id`, media.id, ...rule.params);
    const person = visiblePerson(viewer, 'r.member_id');
    const reactions = await p.db.all<{ member_id: string; emoji: string }>(
      `SELECT r.member_id, r.emoji FROM reactions r WHERE r.media_id = ? AND ${person.sql} ORDER BY r.created_at`,
      media.id,
      ...person.params,
    );
    const name = await names([...comments.map((row) => row.member_id), ...reactions.map((row) => row.member_id)]);
    return c.json({
      comments: comments.map((row) => presentComment(viewer, row, name.get(row.member_id) ?? null)),
      reactions: reactions.map((row) => ({ emoji: row.emoji, by: { id: row.member_id, name: name.get(row.member_id) ?? null }, mine: row.member_id === viewer.id })),
      choices: REACTIONS,
    });
  });

  app.post('/api/media/:mediaId/comments', async (c) => {
    const { row: media, viewer } = await findMedia(p, c);
    if (viewer.role !== 'admin' && viewer.can_comment !== 1) throw new HttpError(403, 'You can’t comment in this album.');
    const input = await readJson<Record<string, unknown>>(c);
    const body = cleanText(input.body, MAX_COMMENT);
    if (!body) throw new HttpError(400, 'Write something first.');

    let parentId: string | null = null;
    if (typeof input.parentId === 'string') {
      // Only a comment the writer can read can be answered. Anything else does not exist to them.
      const rule = visibleComment(viewer);
      const parent = await p.db.first<CommentRow>(`SELECT c.* FROM comments c WHERE c.id = ? AND c.media_id = ? AND ${rule.sql}`, input.parentId, media.id, ...rule.params);
      if (!parent) throw new HttpError(404, 'That comment is no longer there.');
      // A reply to a reply joins the same conversation.
      parentId = parent.parent_id ?? parent.id;
    }

    const row: CommentRow = { id: newId(), media_id: media.id, member_id: viewer.id, parent_id: parentId, body, created_at: now() };
    await p.db.run('INSERT INTO comments (id, media_id, member_id, parent_id, body, created_at) VALUES (?, ?, ?, ?, ?, ?)', row.id, row.media_id, row.member_id, row.parent_id, row.body, row.created_at);
    await tell(media, viewer, parentId);
    return c.json(presentComment(viewer, row, viewer.name), 201);
  });

  /** The writer can delete a comment, and so can a parent. Its replies go with it. */
  app.delete('/api/media/:mediaId/comments/:commentId', async (c) => {
    const { row: media, viewer } = await findMedia(p, c);
    const rule = visibleComment(viewer);
    const comment = await p.db.first<CommentRow>(`SELECT c.* FROM comments c WHERE c.id = ? AND c.media_id = ? AND ${rule.sql}`, c.req.param('commentId'), media.id, ...rule.params);
    if (!comment) throw new HttpError(404, 'Not found.');
    if (comment.member_id !== viewer.id && viewer.role !== 'admin') throw new HttpError(403, 'You can only delete your own comments.');
    await p.db.batch([statement('DELETE FROM comments WHERE parent_id = ?', comment.id), statement('DELETE FROM comments WHERE id = ?', comment.id)]);
    return c.json({ deleted: comment.id });
  });

  app.put('/api/media/:mediaId/reaction', async (c) => {
    const { row: media, viewer } = await findMedia(p, c);
    const { emoji } = await readJson<{ emoji?: unknown }>(c);
    if (typeof emoji !== 'string' || !REACTIONS.includes(emoji)) throw new HttpError(400, 'Choose one of the reactions on offer.');
    await p.db.run(
      `INSERT INTO reactions (media_id, member_id, emoji, created_at) VALUES (?, ?, ?, ?)
       ON CONFLICT (media_id, member_id) DO UPDATE SET emoji = excluded.emoji`,
      media.id,
      viewer.id,
      emoji,
      now(),
    );
    return c.json({ emoji });
  });

  app.delete('/api/media/:mediaId/reaction', async (c) => {
    const { row: media, viewer } = await findMedia(p, c);
    await p.db.run('DELETE FROM reactions WHERE media_id = ? AND member_id = ?', media.id, viewer.id);
    return c.json({ emoji: null });
  });
}
