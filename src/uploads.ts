import type { Hono } from 'hono';

import type { Platform } from './platform';
import { type AppEnv, type Ctx, HttpError, newId, now, readJson, serverOrigin } from './util';

const MIB = 1024 * 1024;
// R2 requires every part except the last to be the same size, and at least 5 MiB.
const DEFAULT_PART_SIZE = 8 * MIB;
const MIN_PART_SIZE = 5 * MIB;
// Workers accept request bodies up to 100 MB on the free plan, so parts stay well under that.
const MAX_PART_SIZE = 64 * MIB;
const MAX_UPLOAD_SIZE = 4 * 1024 * MIB;
// Room for one large video and the few photos a phone may have on the way at once.
const MAX_LOOSE = 6 * 1024 * MIB;
/** How many "send the next part here" answers one response carries. */
const TARGETS_PER_RESPONSE = 32;

export interface UploadRow {
  id: string;
  account_id: string;
  storage_key: string;
  storage_upload_id: string;
  content_type: string;
  total_size: number;
  part_size: number;
  completed_at: number | null;
}

async function loadUpload(p: Platform, c: Ctx): Promise<UploadRow> {
  const row = await p.db.first<UploadRow>('SELECT * FROM uploads WHERE id = ? AND account_id = ?', c.req.param('id') ?? '', c.var.account.id);
  if (!row) throw new HttpError(404, 'Upload not found.');
  return row;
}

const partCount = (row: Pick<UploadRow, 'total_size' | 'part_size'>) => Math.ceil(row.total_size / row.part_size);

function expectedPartSize(row: UploadRow, partNumber: number): number {
  const count = partCount(row);
  if (!Number.isInteger(partNumber) || partNumber < 1 || partNumber > count) throw new HttpError(400, `Part number must be between 1 and ${count}.`);
  return partNumber < count ? row.part_size : row.total_size - row.part_size * (count - 1);
}

/**
 * What the server already holds, and where to send what it does not.
 *
 * The app never works out an upload address for itself: it sends each part to the `url` it is
 * given. Today that is always this server (`auth: true` means "send your device secret"). A
 * server whose storage accepts uploads directly could answer with a signed address instead, and
 * a `confirm` address to report the part's etag to afterwards; apps already handle both.
 */
async function uploadState(p: Platform, c: Ctx, row: UploadRow) {
  const stored = await p.db.all<{ part_number: number }>('SELECT part_number FROM upload_parts WHERE upload_id = ? ORDER BY part_number', row.id);
  const uploadedParts = stored.map((part) => part.part_number);
  const targets = [];
  for (let part = 1; part <= partCount(row) && targets.length < TARGETS_PER_RESPONSE; part++) {
    if (!uploadedParts.includes(part)) targets.push({ part, url: `${serverOrigin(p, c)}/api/uploads/${row.id}/parts/${part}`, auth: true });
  }
  return {
    id: row.id,
    size: row.total_size,
    partSize: row.part_size,
    partCount: partCount(row),
    completed: row.completed_at !== null,
    uploadedParts,
    targets: row.completed_at === null ? targets : [],
  };
}

/** Parses a Range header for a file of known size. Only a single range is supported, which is all video players ask for. */
function parseRange(header: string | undefined, size: number): { offset: number; length: number } | null {
  const match = header?.match(/^bytes=(\d*)-(\d*)$/);
  if (!match || (!match[1] && !match[2])) return null;
  if (!match[1]) {
    const length = Math.min(Number(match[2]), size);
    return length > 0 ? { offset: size - length, length } : null;
  }
  const offset = Number(match[1]);
  const end = match[2] ? Math.min(Number(match[2]), size - 1) : size - 1;
  return offset <= end ? { offset, length: end - offset + 1 } : null;
}

export function uploadRoutes(app: Hono<AppEnv>, p: Platform) {
  app.post('/api/uploads', async (c) => {
    const body = await readJson<{ size?: unknown; contentType?: unknown; partSize?: unknown }>(c);
    const size = body.size;
    if (typeof size !== 'number' || !Number.isInteger(size) || size <= 0 || size > MAX_UPLOAD_SIZE) throw new HttpError(400, 'size must be a positive number of bytes.');
    const partSize = body.partSize ?? DEFAULT_PART_SIZE;
    if (typeof partSize !== 'number' || !Number.isInteger(partSize) || partSize < MIN_PART_SIZE || partSize > MAX_PART_SIZE) {
      throw new HttpError(400, `partSize must be between ${MIN_PART_SIZE} and ${MAX_PART_SIZE} bytes.`);
    }
    const contentType = typeof body.contentType === 'string' && body.contentType ? body.contentType.slice(0, 100) : 'application/octet-stream';

    // What one account has sent but not yet put in an album is limited too, so the album limits cannot be walked around.
    const looseLimit = p.config.openSignup ? Math.min(MAX_LOOSE, p.config.albumBytes ?? MAX_LOOSE) : p.config.albumBytes;
    if (looseLimit !== null && !c.var.account.isOwner) {
      const loose = await p.db.first<{ n: number }>(
        `SELECT COALESCE(SUM(total_size), 0) AS n FROM uploads WHERE account_id = ?
           AND id NOT IN (SELECT file_upload_id FROM media) AND id NOT IN (SELECT thumb_upload_id FROM media)`,
        c.var.account.id,
      );
      if ((loose?.n ?? 0) + size > looseLimit) throw new HttpError(403, 'Too much is waiting to be added to an album. Finish adding that first.');
    }

    const id = newId();
    const key = `uploads/${id}`;
    const storageUploadId = await p.storage.createMultipart(key, contentType);
    const row: UploadRow = {
      id,
      account_id: c.var.account.id,
      storage_key: key,
      storage_upload_id: storageUploadId,
      content_type: contentType,
      total_size: size,
      part_size: partSize,
      completed_at: null,
    };
    await p.db.run(
      'INSERT INTO uploads (id, account_id, storage_key, storage_upload_id, content_type, total_size, part_size, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
      row.id,
      row.account_id,
      row.storage_key,
      row.storage_upload_id,
      row.content_type,
      row.total_size,
      row.part_size,
      now(),
    );
    return c.json(await uploadState(p, c, row), 201);
  });

  /** What a phone asks after being interrupted, to learn where to resume. */
  app.get('/api/uploads/:id', async (c) => c.json(await uploadState(p, c, await loadUpload(p, c))));

  /** Receives one part and streams it straight into storage. The body is never buffered or inspected here. */
  app.put('/api/uploads/:id/parts/:part', async (c) => {
    const row = await loadUpload(p, c);
    if (row.completed_at !== null) throw new HttpError(409, 'This upload is already complete.');
    const partNumber = Number(c.req.param('part'));
    const expected = expectedPartSize(row, partNumber);
    const declared = Number(c.req.header('content-length'));
    if (declared !== expected) throw new HttpError(400, `Part ${partNumber} must be exactly ${expected} bytes, got ${declared}.`);
    const body = c.req.raw.body;
    if (!body) throw new HttpError(400, 'Part body is missing.');

    const etag = await p.storage.putPart(row.storage_key, row.storage_upload_id, partNumber, body, expected);
    await p.db.run('INSERT OR REPLACE INTO upload_parts (upload_id, part_number, etag, size) VALUES (?, ?, ?, ?)', row.id, partNumber, etag, expected);
    return c.json({ partNumber });
  });

  app.post('/api/uploads/:id/complete', async (c) => {
    const row = await loadUpload(p, c);
    if (row.completed_at !== null) return c.json({ id: row.id, size: row.total_size });
    const parts = await p.db.all<{ part_number: number; etag: string }>('SELECT part_number, etag FROM upload_parts WHERE upload_id = ? ORDER BY part_number', row.id);
    if (parts.length !== partCount(row)) throw new HttpError(409, `Only ${parts.length} of ${partCount(row)} parts have been uploaded.`);

    const size = await p.storage.completeMultipart(
      row.storage_key,
      row.storage_upload_id,
      parts.map((part) => ({ partNumber: part.part_number, etag: part.etag })),
    );
    if (size !== row.total_size) throw new HttpError(500, 'Stored size does not match the declared size.');
    await p.db.run('UPDATE uploads SET completed_at = ? WHERE id = ?', now(), row.id);
    return c.json({ id: row.id, size });
  });

  /** Lets the uploader fetch their own finished upload. Everyone else reads files through /api/media. */
  app.get('/api/uploads/:id/file', async (c) => {
    const row = await loadUpload(p, c);
    if (row.completed_at === null) throw new HttpError(404, 'Upload is not complete.');
    return serveStored(p, c, row);
  });
}

/**
 * Streams a stored file, or the byte range asked for, which is how video players seek.
 * Downloads always come through here so that every request is checked; the storage is never public.
 */
export async function serveStored(p: Platform, c: Ctx, row: Pick<UploadRow, 'storage_key' | 'content_type' | 'total_size'>): Promise<Response> {
  const range = parseRange(c.req.header('range'), row.total_size);
  const body = await p.storage.read(row.storage_key, range ?? undefined);
  if (!body) throw new HttpError(404, 'File is missing from storage.');

  const headers = new Headers({ 'content-type': row.content_type, 'accept-ranges': 'bytes', 'cache-control': 'private, no-store' });
  if (range) {
    headers.set('content-range', `bytes ${range.offset}-${range.offset + range.length - 1}/${row.total_size}`);
    headers.set('content-length', String(range.length));
    return new Response(body, { status: 206, headers });
  }
  headers.set('content-length', String(row.total_size));
  return new Response(body, { headers });
}
