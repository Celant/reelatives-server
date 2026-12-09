import type { Storage } from '../platform';

/** Cloudflare's R2, reached through the Worker's bucket binding, so no storage keys are needed. */
export function r2Storage(bucket: R2Bucket): Storage {
  return {
    createMultipart: async (key, contentType) => (await bucket.createMultipartUpload(key, { httpMetadata: { contentType } })).uploadId,
    putPart: async (key, uploadId, partNumber, body) => (await bucket.resumeMultipartUpload(key, uploadId).uploadPart(partNumber, body)).etag,
    completeMultipart: async (key, uploadId, parts) => (await bucket.resumeMultipartUpload(key, uploadId).complete(parts)).size,
    abortMultipart: (key, uploadId) => bucket.resumeMultipartUpload(key, uploadId).abort(),
    read: async (key, range) => (await bucket.get(key, range ? { range } : undefined))?.body ?? null,
    remove: (key) => bucket.delete(key),
  };
}
