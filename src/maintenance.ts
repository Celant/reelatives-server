import type { Platform } from './platform';
import { forgetMedia } from './social';
import { now } from './util';

const DAY_MS = 24 * 60 * 60 * 1000;
/** An upload nobody has finished after this long is given up on. */
const ABANDONED_UPLOAD_MS = 7 * DAY_MS;
/** Used and expired links are kept for a while so a late tap gets a clear "already used" or "expired". */
const OLD_INVITE_MS = 30 * DAY_MS;

/** A deleted photo or video can still be recovered from the database for this long, then its files go. */
const DELETED_MEDIA_MS = 30 * DAY_MS;
/** A finished upload that was never added to an album. */
const ORPHAN_UPLOAD_MS = 7 * DAY_MS;

/** Housekeeping, run once a day by whatever scheduler the platform has. */
export async function runMaintenance(p: Platform): Promise<void> {
  await p.db.run('DELETE FROM challenges WHERE expires_at < ?', now());
  await p.db.run('DELETE FROM invites WHERE expires_at < ?', now() - OLD_INVITE_MS);

  const abandoned = await p.db.all<{ id: string; storage_key: string; storage_upload_id: string }>(
    'SELECT id, storage_key, storage_upload_id FROM uploads WHERE completed_at IS NULL AND created_at < ? LIMIT 50',
    now() - ABANDONED_UPLOAD_MS,
  );
  for (const upload of abandoned) {
    await p.storage.abortMultipart(upload.storage_key, upload.storage_upload_id).catch((error) => console.error('Could not abort upload', upload.id, error));
    await p.db.batch([
      { sql: 'DELETE FROM upload_parts WHERE upload_id = ?', params: [upload.id] },
      { sql: 'DELETE FROM uploads WHERE id = ?', params: [upload.id] },
    ]);
  }

  const purge = async (upload: { id: string; storage_key: string }) => {
    await p.storage.remove(upload.storage_key).catch((error) => console.error('Could not remove file', upload.id, error));
    await p.db.batch([
      { sql: 'DELETE FROM upload_parts WHERE upload_id = ?', params: [upload.id] },
      { sql: 'DELETE FROM uploads WHERE id = ?', params: [upload.id] },
    ]);
  };

  const deleted = await p.db.all<{ id: string; file_upload_id: string; thumb_upload_id: string }>(
    'SELECT id, file_upload_id, thumb_upload_id FROM media WHERE deleted_at IS NOT NULL AND deleted_at < ? LIMIT 50',
    now() - DELETED_MEDIA_MS,
  );
  for (const item of deleted) {
    const uploads = await p.db.all<{ id: string; storage_key: string }>('SELECT id, storage_key FROM uploads WHERE id IN (?, ?)', item.file_upload_id, item.thumb_upload_id);
    await p.db.batch([
      ...forgetMedia(item.id),
      { sql: 'DELETE FROM media_groups WHERE media_id = ?', params: [item.id] },
      { sql: 'DELETE FROM media WHERE id = ?', params: [item.id] },
    ]);
    for (const upload of uploads) await purge(upload);
  }

  const orphans = await p.db.all<{ id: string; storage_key: string }>(
    `SELECT id, storage_key FROM uploads WHERE completed_at IS NOT NULL AND completed_at < ?
       AND id NOT IN (SELECT file_upload_id FROM media) AND id NOT IN (SELECT thumb_upload_id FROM media) LIMIT 50`,
    now() - ORPHAN_UPLOAD_MS,
  );
  for (const upload of orphans) await purge(upload);
}
