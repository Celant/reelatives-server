import { createReadStream, createWriteStream } from 'node:fs';
import { mkdir, rename, rm, stat } from 'node:fs/promises';
import { dirname, join, resolve, sep } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { ReadableStream as NodeWebStream } from 'node:stream/web';

import type { Storage } from '../platform';
import { HttpError } from '../util';

/** Files in a folder. Parts wait in a staging folder and are joined into one file on completion. */
export function diskStorage(root: string): Storage {
  const base = resolve(root);
  const inside = (...segments: string[]) => {
    const path = resolve(base, ...segments);
    if (!path.startsWith(base + sep)) throw new Error(`Refusing to touch a path outside the media folder: ${path}`);
    return path;
  };
  const staging = (uploadId: string) => inside('.parts', uploadId);
  const partFile = (uploadId: string, partNumber: number) => join(staging(uploadId), `${partNumber}.part`);

  return {
    async createMultipart() {
      const uploadId = crypto.randomUUID();
      await mkdir(staging(uploadId), { recursive: true });
      return uploadId;
    },

    async putPart(_key, uploadId, partNumber, body, size) {
      const target = partFile(uploadId, partNumber);
      const temporary = `${target}.${crypto.randomUUID()}.tmp`;
      try {
        await pipeline(Readable.fromWeb(body as unknown as NodeWebStream<Uint8Array>), createWriteStream(temporary));
        const written = (await stat(temporary)).size;
        if (written !== size) throw new HttpError(400, `Part ${partNumber} must be exactly ${size} bytes, got ${written}.`);
        await rename(temporary, target);
      } catch (error) {
        await rm(temporary, { force: true });
        throw error;
      }
      return `${partNumber}-${size}`;
    },

    async completeMultipart(key, uploadId, parts) {
      const target = inside(key);
      const temporary = `${target}.${uploadId}.tmp`;
      await mkdir(dirname(target), { recursive: true });
      const out = createWriteStream(temporary);
      try {
        for (const part of [...parts].sort((a, b) => a.partNumber - b.partNumber)) {
          await pipeline(createReadStream(partFile(uploadId, part.partNumber)), out, { end: false });
        }
        await new Promise<void>((done, failed) => out.end((error?: Error | null) => (error ? failed(error) : done())));
        await rename(temporary, target);
      } catch (error) {
        out.destroy();
        await rm(temporary, { force: true });
        throw error;
      }
      await rm(staging(uploadId), { recursive: true, force: true });
      return (await stat(target)).size;
    },

    async abortMultipart(_key, uploadId) {
      await rm(staging(uploadId), { recursive: true, force: true });
    },

    async read(key, range) {
      const path = inside(key);
      if (!(await stat(path).catch(() => null))) return null;
      const stream = range ? createReadStream(path, { start: range.offset, end: range.offset + range.length - 1 }) : createReadStream(path);
      return Readable.toWeb(stream) as unknown as ReadableStream<Uint8Array>;
    },

    async remove(key) {
      await rm(inside(key), { force: true });
    },
  };
}
