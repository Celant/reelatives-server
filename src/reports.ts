import type { Hono } from 'hono';

import { deleteAlbum, type MemberRow, requireMember } from './albums';
import { requireAdminToken } from './auth';
import { type Platform, statement } from './platform';
import { notify } from './push';
import { visibleComment } from './social';
import { serveStored, type UploadRow } from './uploads';
import { type AppEnv, cleanText, type Ctx, HttpError, newId, now, readJson } from './util';

const REASONS = ['unwanted', 'abusive', 'illegal', 'other'];
type FindMedia = (p: Platform, c: Ctx) => Promise<{ row: { id: string; album_id: string; member_id: string | null; kind: string }; viewer: MemberRow }>;

interface ReportRow {
  id: string;
  album_id: string;
  kind: 'media' | 'comment';
  media_id: string;
  comment_id: string | null;
  comment_body: string | null;
  comment_member_id: string | null;
  reason: string;
  note: string;
  created_at: number;
}

/** Lets whoever runs the server know there is something to look at. Says nothing about what. */
async function tellServer(p: Platform): Promise<void> {
  if (!p.config.reportWebhook) return;
  await fetch(p.config.reportWebhook, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ text: `${p.config.serverName}: a new report is waiting.` }),
    signal: AbortSignal.timeout(5000),
  }).catch((error) => console.error('Report webhook failed:', error));
}

const hide = (memberId: string, kind: 'person' | 'media' | 'comment', targetId: string) =>
  statement('INSERT OR IGNORE INTO hidden (member_id, kind, target_id, created_at) VALUES (?, ?, ?, ?)', memberId, kind, targetId, now());

/** Reporting, and hiding a person from your own view. For signed-in members. */
export function reportRoutes(app: Hono<AppEnv>, p: Platform, findMedia: FindMedia) {
  const reason = async (c: Ctx) => {
    const body = await readJson<{ reason?: unknown; note?: unknown }>(c);
    if (typeof body.reason !== 'string' || !REASONS.includes(body.reason)) throw new HttpError(400, 'Choose a reason.');
    return { reason: body.reason, note: cleanText(body.note, 500) ?? '' };
  };

  /**
   * A photo or video. Parents have already seen everything in the album, so this goes to whoever
   * runs the server. It disappears for the person who reported it straight away.
   */
  app.post('/api/media/:mediaId/report', async (c) => {
    const { row, viewer } = await findMedia(p, c);
    if (row.member_id === viewer.id) throw new HttpError(400, 'This is yours. You can delete it.');
    const input = await reason(c);
    await p.db.batch([
      statement(
        `INSERT INTO reports (id, album_id, reporter_id, kind, media_id, reason, note, for_parents, for_server, created_at) VALUES (?, ?, ?, 'media', ?, ?, ?, 0, 1, ?)`,
        newId(),
        row.album_id,
        viewer.id,
        row.id,
        input.reason,
        input.note,
        now(),
      ),
      hide(viewer.id, 'media', row.id),
    ]);
    await tellServer(p);
    return c.json({ reported: row.id }, 201);
  });

  /**
   * A comment. It goes to the album's parents. It also goes to whoever runs the server when it is
   * said to be illegal, or when a parent wrote it or reported it, since then the parents cannot settle it.
   */
  app.post('/api/media/:mediaId/comments/:commentId/report', async (c) => {
    const { row: media, viewer } = await findMedia(p, c);
    const rule = visibleComment(viewer);
    const comment = await p.db.first<{ id: string; member_id: string; body: string }>(
      `SELECT c.id, c.member_id, c.body FROM comments c WHERE c.id = ? AND c.media_id = ? AND ${rule.sql}`,
      c.req.param('commentId'),
      media.id,
      ...rule.params,
    );
    if (!comment) throw new HttpError(404, 'That comment is no longer there.');
    if (comment.member_id === viewer.id) throw new HttpError(400, 'This is yours. You can delete it.');
    const input = await reason(c);
    const writer = await p.db.first<{ role: string }>('SELECT role FROM members WHERE id = ?', comment.member_id);
    const forParents = viewer.role !== 'admin';
    const forServer = input.reason === 'illegal' || viewer.role === 'admin' || writer?.role === 'admin';
    await p.db.batch([
      statement(
        `INSERT INTO reports (id, album_id, reporter_id, kind, media_id, comment_id, comment_body, comment_member_id, reason, note, for_parents, for_server, created_at)
         VALUES (?, ?, ?, 'comment', ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        newId(),
        media.album_id,
        viewer.id,
        media.id,
        comment.id,
        comment.body,
        comment.member_id,
        input.reason,
        input.note,
        forParents ? 1 : 0,
        forServer ? 1 : 0,
        now(),
      ),
      hide(viewer.id, 'comment', comment.id),
    ]);
    if (forParents) {
      const parents = await p.db.all<{ id: string }>("SELECT id FROM members WHERE album_id = ? AND role = 'admin' AND account_id IS NOT NULL", media.album_id);
      const album = await p.db.first<{ name: string }>('SELECT name FROM albums WHERE id = ?', media.album_id);
      // Nobody is named: not who reported it, and not who wrote it.
      await notify(p, parents.map((parent) => parent.id), 'report', { title: album?.name ?? 'Reelatives', body: 'Someone reported a comment.', url: `/album/${media.album_id}/reports` });
    }
    if (forServer) await tellServer(p);
    return c.json({ reported: comment.id }, 201);
  });

  const requireParent = async (c: Ctx) => {
    const member = await requireMember(p, c, c.req.param('albumId') ?? '');
    if (member.role !== 'admin') throw new HttpError(403, 'Only a parent can do that.');
    return member;
  };

  /** Reported comments a parent has yet to decide about. Never says who reported them. */
  app.get('/api/albums/:albumId/reports', async (c) => {
    const parent = await requireParent(c);
    const rows = await p.db.all<ReportRow & { writer: string | null; still_there: number }>(
      `SELECT r.*, w.name AS writer, EXISTS (SELECT 1 FROM comments c WHERE c.id = r.comment_id) AS still_there
       FROM reports r LEFT JOIN members w ON w.id = r.comment_member_id
       WHERE r.album_id = ? AND r.for_parents = 1 AND r.parents_done_at IS NULL ORDER BY r.created_at DESC LIMIT 100`,
      parent.album_id,
    );
    return c.json({
      reports: rows.map((row) => ({
        id: row.id,
        reason: row.reason,
        note: row.note,
        createdAt: row.created_at,
        mediaId: row.media_id,
        comment: { id: row.comment_id, body: row.comment_body ?? '', by: row.writer, exists: row.still_there === 1 },
      })),
    });
  });

  /** A parent removes the comment or keeps it. Either way the report is done with. */
  app.post('/api/albums/:albumId/reports/:reportId', async (c) => {
    const parent = await requireParent(c);
    const report = await p.db.first<ReportRow>('SELECT * FROM reports WHERE id = ? AND album_id = ? AND for_parents = 1', c.req.param('reportId'), parent.album_id);
    if (!report) throw new HttpError(404, 'Not found.');
    const { action } = await readJson<{ action?: unknown }>(c);
    if (action !== 'remove' && action !== 'keep') throw new HttpError(400, 'action must be remove or keep.');
    await p.db.batch([
      ...(action === 'remove' && report.comment_id
        ? [statement('DELETE FROM comments WHERE parent_id = ?', report.comment_id), statement('DELETE FROM comments WHERE id = ?', report.comment_id)]
        : []),
      // Several people may have reported the same comment; one decision answers them all.
      statement('UPDATE reports SET parents_done_at = ? WHERE album_id = ? AND comment_id = ? AND parents_done_at IS NULL', now(), parent.album_id, report.comment_id),
    ]);
    return c.json({ done: report.id });
  });

  /** People this person has hidden from their own view. */
  app.get('/api/albums/:albumId/hidden', async (c) => {
    const member = await requireMember(p, c, c.req.param('albumId'));
    const rows = await p.db.all<{ id: string; name: string | null }>(
      "SELECT m.id, m.name FROM hidden h JOIN members m ON m.id = h.target_id WHERE h.member_id = ? AND h.kind = 'person' ORDER BY h.created_at",
      member.id,
    );
    return c.json({ people: rows });
  });

  /** Hides someone's photos, comments and reactions from the caller alone. The other person is not told. */
  app.post('/api/albums/:albumId/hidden', async (c) => {
    const member = await requireMember(p, c, c.req.param('albumId'));
    const { memberId } = await readJson<{ memberId?: unknown }>(c);
    if (typeof memberId !== 'string' || memberId === member.id) throw new HttpError(400, 'Choose someone else in the album.');
    // Only someone the caller can already see, so this cannot be used to find out who else is here.
    const seen = await p.db.first(
      `SELECT 1 FROM members m WHERE m.id = ? AND m.album_id = ? AND (? = 1 OR m.role = 'admin' OR m.id NOT IN (
         SELECT theirs.member_id FROM keep_apart_sides mine JOIN keep_apart_sides theirs ON theirs.rule_id = mine.rule_id AND theirs.side != mine.side
         WHERE mine.member_id = ?))`,
      memberId,
      member.album_id,
      member.role === 'admin' ? 1 : 0,
      member.id,
    );
    if (!seen) throw new HttpError(404, 'Member not found.');
    await p.db.batch([hide(member.id, 'person', memberId)]);
    return c.json({ hidden: memberId }, 201);
  });

  app.delete('/api/albums/:albumId/hidden/:memberId', async (c) => {
    const member = await requireMember(p, c, c.req.param('albumId'));
    await p.db.run("DELETE FROM hidden WHERE member_id = ? AND kind = 'person' AND target_id = ?", member.id, c.req.param('memberId'));
    return c.json({ hidden: null });
  });
}

/**
 * For whoever runs the server, with the admin token: the reports sent to them. Each shows only the
 * one photo or comment it is about. Registered before the sign-in check.
 */
export function serverReportRoutes(app: Hono<AppEnv>, p: Platform) {
  const find = async (c: Ctx) => {
    await requireAdminToken(p, c);
    const report = await p.db.first<ReportRow>('SELECT * FROM reports WHERE id = ? AND for_server = 1', c.req.param('reportId') ?? '');
    if (!report) throw new HttpError(404, 'Not found.');
    return report;
  };

  app.get('/api/admin/reports', async (c) => {
    await requireAdminToken(p, c);
    const rows = await p.db.all<ReportRow & { album_name: string; media_kind: string | null }>(
      `SELECT r.*, a.name AS album_name, m.kind AS media_kind FROM reports r JOIN albums a ON a.id = r.album_id
       LEFT JOIN media m ON m.id = r.media_id AND m.deleted_at IS NULL
       WHERE r.for_server = 1 AND r.server_done_at IS NULL ORDER BY r.created_at LIMIT 100`,
    );
    return c.json({
      reports: rows.map((row) => ({
        id: row.id,
        kind: row.kind,
        reason: row.reason,
        note: row.note,
        createdAt: row.created_at,
        albumId: row.album_id,
        albumName: row.album_name,
        comment: row.kind === 'comment' ? row.comment_body : null,
        // Null once the photo has been deleted by the family.
        mediaKind: row.media_kind,
        file: row.media_kind ? `/api/admin/reports/${row.id}/file` : null,
        thumb: row.media_kind ? `/api/admin/reports/${row.id}/thumb` : null,
      })),
    });
  });

  for (const [path, column] of [
    ['file', 'file_upload_id'],
    ['thumb', 'thumb_upload_id'],
  ] as const) {
    app.get(`/api/admin/reports/:reportId/${path}`, async (c) => {
      const report = await find(c);
      const upload = await p.db.first<UploadRow>(`SELECT u.* FROM media m JOIN uploads u ON u.id = m.${column} WHERE m.id = ? AND m.deleted_at IS NULL`, report.media_id);
      if (!upload) throw new HttpError(404, 'Not found.');
      return serveStored(p, c, upload);
    });
  }

  /** remove takes the photo or comment down, dismiss leaves it, close-album deletes the whole album. */
  app.post('/api/admin/reports/:reportId', async (c) => {
    const report = await find(c);
    const { action } = await readJson<{ action?: unknown }>(c);
    if (action === 'close-album') {
      await p.db.batch(deleteAlbum(report.album_id));
      return c.json({ done: report.id, action });
    }
    if (action !== 'remove' && action !== 'dismiss') throw new HttpError(400, 'action must be remove, dismiss or close-album.');
    const takeDown =
      action !== 'remove'
        ? []
        : report.kind === 'media'
          ? [statement('UPDATE media SET deleted_at = ? WHERE id = ? AND deleted_at IS NULL', now(), report.media_id)]
          : [statement('DELETE FROM comments WHERE parent_id = ?', report.comment_id), statement('DELETE FROM comments WHERE id = ?', report.comment_id)];
    await p.db.batch([...takeDown, statement('UPDATE reports SET server_done_at = ? WHERE id = ?', now(), report.id)]);
    return c.json({ done: report.id, action });
  });
}
