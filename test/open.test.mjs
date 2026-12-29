// Checks of a server that anyone may sign up on. Start one with small limits, for example:
//   OPEN_SIGNUP=true DEVICE_CHECK=test FREE_PHOTOS=3 FREE_VIDEO_MINUTES=1 ADMIN_TOKEN=test SIGNUPS_PER_ADDRESS=2 SIGNUPS_PER_DAY=6 PUSH_URL=off node dist/server.mjs
// Usage: node test/open.test.mjs [serverUrl] [adminToken]
import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, randomBytes } from 'node:crypto';

const SERVER = (process.argv[2] ?? 'http://localhost:8787').replace(/\/$/, '');
const ADMIN = { 'x-admin-token': process.argv[3] ?? 'test' };
const b64url = (buf) => Buffer.from(buf).toString('base64url');
const sha256 = (data) => createHash('sha256').update(data).digest();

const api = (path, { method = 'GET', secret, body, headers = {}, raw } = {}) =>
  fetch(path.startsWith('http') ? path : SERVER + path, {
    method,
    headers: { ...(secret ? { authorization: `Bearer ${secret}` } : {}), ...(body !== undefined && !raw ? { 'content-type': 'application/json' } : {}), ...headers },
    body: body === undefined ? undefined : raw ? body : JSON.stringify(body),
  });
const expectJson = async (res, status) => {
  const body = await res.json();
  assert.equal(res.status, status, `expected ${status}, got ${res.status}: ${JSON.stringify(body)}`);
  return body;
};
const get = async (path, secret, status = 200) => expectJson(await api(path, { secret }), status);
const post = async (path, secret, body, status = 201, headers) => expectJson(await api(path, { method: 'POST', secret, body: body ?? {}, headers }), status);
const del = async (path, secret, status = 200) => expectJson(await api(path, { method: 'DELETE', secret }), status);

let passed = 0;
async function step(name, fn) {
  await fn();
  passed++;
  console.log(`  ok  ${name}`);
}

console.log(`Testing ${SERVER}`);
const info = await get('/.well-known/reelatives');
assert.equal(info.openSignup, true, 'start the server with OPEN_SIGNUP=true');
assert.deepEqual(info.free, { photos: 3, videoMinutes: 1 }, 'start the server with FREE_PHOTOS=3 FREE_VIDEO_MINUTES=1');

/** Saves a passkey for an account, with a software authenticator standing in for the phone. */
async function savePasskey(secret) {
  const rpId = info.linkHost.split(':')[0];
  const jwk = generateKeyPairSync('ec', { namedCurve: 'P-256' }).publicKey.export({ format: 'jwk' });
  const id = randomBytes(16);
  const bytes = (buf) => Buffer.concat([Buffer.from([0x58, buf.length]), buf]);
  const options = await post('/api/passkeys/register/options', secret, undefined, 200);
  const challenge = b64url(sha256(`${SERVER}\n${options.nonce}`));
  const key = Buffer.concat([Buffer.from([0xa5, 0x01, 0x02, 0x03, 0x26, 0x20, 0x01, 0x21]), bytes(Buffer.from(jwk.x, 'base64url')), Buffer.from([0x22]), bytes(Buffer.from(jwk.y, 'base64url'))]);
  const authData = Buffer.concat([sha256(rpId), Buffer.from([0x45, 0, 0, 0, 0]), Buffer.alloc(16), Buffer.from([0, id.length]), id, key]);
  const attestationObject = Buffer.concat([
    Buffer.from([0xa3, 0x63]), Buffer.from('fmt'), Buffer.from([0x64]), Buffer.from('none'),
    Buffer.from([0x67]), Buffer.from('attStmt'), Buffer.from([0xa0]),
    Buffer.from([0x68]), Buffer.from('authData'), Buffer.from([0x58, authData.length]), authData,
  ]);
  const clientDataJSON = Buffer.from(JSON.stringify({ type: 'webauthn.create', challenge, origin: `https://${rpId}`, crossOrigin: false }));
  const response = { id: b64url(id), rawId: b64url(id), type: 'public-key', clientExtensionResults: {}, response: { clientDataJSON: b64url(clientDataJSON), attestationObject: b64url(attestationObject), transports: ['internal'] } };
  await post('/api/passkeys/register/verify', secret, { challengeId: options.challengeId, response, name: 'Test phone' });
}

const upload = async (secret, contentType, status = 201) => {
  const bytes = randomBytes(2048);
  const created = await post('/api/uploads', secret, { size: bytes.length, contentType }, status);
  if (status !== 201) return created;
  await expectJson(await api(created.targets[0].url, { method: 'PUT', secret, body: bytes, raw: true }), 200);
  await post(`/api/uploads/${created.id}/complete`, secret, undefined, 200);
  return created;
};
const addPhoto = async (secret, albumId, status = 201) => {
  const file = await upload(secret, 'image/jpeg');
  const thumb = await upload(secret, 'image/jpeg');
  return post(`/api/albums/${albumId}/media`, secret, { kind: 'photo', width: 100, height: 100, fileUploadId: file.id, thumbUploadId: thumb.id }, status);
};

const addVideo = async (secret, albumId, status = 201) => {
  const file = await upload(secret, 'video/mp4');
  const thumb = await upload(secret, 'image/jpeg');
  return post(`/api/albums/${albumId}/media`, secret, { kind: 'video', width: 100, height: 100, durationMs: 40_000, fileUploadId: file.id, thumbUploadId: thumb.id }, status);
};

/** What a phone sends to show it is the published app. Empty on a server that does not ask. */
const proof = async () => {
  if (!info.deviceCheck) return {};
  const challenge = await post('/api/signup/challenge');
  return { challengeId: challenge.challengeId, device: { platform: 'test', token: b64url(sha256(`signup\n${challenge.nonce}`)) } };
};

let parent;
let album;
await step('signing up needs the terms agreed to', async () => {
  await post('/api/signup', undefined, { deviceName: 'Test phone' }, 400);
  parent = await post('/api/signup', undefined, { deviceName: 'Test phone', acceptedTerms: true, ...(await proof()) });
  assert.equal((await get('/api/me', parent.secret)).account.canCreateAlbums, true);
});
await step('a phone has to prove it is the app, once per proof, where the server asks', async () => {
  if (!info.deviceCheck) return;
  assert.equal(info.deviceCheck.required, true);
  // Nothing sent, as an older build or a script would.
  assert.match((await post('/api/signup', undefined, { acceptedTerms: true }, 403)).error, /could not be checked/);
  // A proof for some other challenge.
  const made = await proof();
  await post('/api/signup', undefined, { acceptedTerms: true, challengeId: made.challengeId, device: { platform: 'test', token: 'wrong' } }, 403);
  // That attempt used the challenge up, so the right answer to it is now too late.
  await post('/api/signup', undefined, { acceptedTerms: true, ...made }, 403);
  // A proof of a kind this server has no way to check.
  const android = await proof();
  await post('/api/signup', undefined, { acceptedTerms: true, challengeId: android.challengeId, device: { platform: 'android', token: 'x'.repeat(40) } }, 403);
});
await step('each account gets one album, with or without a passkey', async () => {
  album = await post('/api/albums', parent.secret, { name: 'Ours', myName: 'Sam' });
  await savePasskey(parent.secret);
  await post('/api/albums', parent.secret, { name: 'Another', myName: 'Sam' }, 403);
});
await step('free video runs out without stopping photos, and nothing is deleted', async () => {
  await addVideo(parent.secret, album.id);
  // The allowance has to be used up before a video is refused, so this one may run over.
  await addVideo(parent.secret, album.id);
  const refused = await addVideo(parent.secret, album.id, 403);
  assert.match(refused.error, /1 minutes of free video/);
  await addPhoto(parent.secret, album.id);
  const detail = await get(`/api/albums/${album.id}`, parent.secret);
  assert.deepEqual(detail.usage, { paidUntil: null, paid: false, renews: false, photos: { used: 1, limit: 3 }, videoMs: { used: 80_000, limit: 60_000 }, bytes: { used: 12288, limit: null } });
  assert.deepEqual(detail.storage, { used: 12288, limit: null });
  assert.deepEqual(detail.adding, { photos: true, videos: false });
});
await step('free photos run out at their own limit', async () => {
  await addPhoto(parent.secret, album.id);
  await addPhoto(parent.secret, album.id);
  const refused = await addPhoto(parent.secret, album.id, 403);
  assert.match(refused.error, /3 free photos/);
  assert.equal((await get(`/api/albums/${album.id}/media`, parent.secret)).items.length, 5);
});
await step('a relative who can add is told whether there is room, and not how much the album holds', async () => {
  const invite = await post(`/api/albums/${album.id}/invites`, parent.secret, { name: 'Grandad', canUpload: true });
  const grandad = await post('/api/join', undefined, { token: invite.link.slice(invite.link.lastIndexOf('/') + 1) });
  const detail = await get(`/api/albums/${album.id}`, grandad.secret);
  assert.deepEqual(detail.adding, { photos: false, videos: false });
  assert.equal(detail.usage, undefined);
  assert.equal(detail.storage, undefined);
});
await step('a paid album takes more of both, and goes back to the free limits when the time runs out', async () => {
  const plan = `/api/admin/albums/${album.id}/plan`;
  await expectJson(await api(plan, { method: 'POST', body: { days: 30 } }), 403);
  await expectJson(await api(plan, { method: 'POST', body: { days: 0 }, headers: ADMIN }), 400);
  const paid = await expectJson(await api(plan, { method: 'POST', body: { days: 30 }, headers: ADMIN }), 200);
  assert.equal(paid.paid, true);
  assert.equal(paid.photos.limit, null);
  assert.equal(paid.videoMs.limit, null);
  assert.equal(paid.bytes.limit, 100 * 1024 ** 3);
  // More paid time is added to what is left.
  const longer = await expectJson(await api(plan, { method: 'POST', body: { days: 30 }, headers: ADMIN }), 200);
  assert.equal(longer.paidUntil - paid.paidUntil, 30 * 24 * 60 * 60 * 1000);
  await addVideo(parent.secret, album.id);
  await addPhoto(parent.secret, album.id);
  const ended = await expectJson(await api(plan, { method: 'POST', body: { paidUntil: null }, headers: ADMIN }), 200);
  assert.equal(ended.paid, false);
  await addVideo(parent.secret, album.id, 403);
  await addPhoto(parent.secret, album.id, 403);
  assert.equal((await get(`/api/albums/${album.id}/media`, parent.secret)).items.length, 7);
  assert.deepEqual((await expectJson(await api(plan, { headers: ADMIN }), 200)).photos, { used: 4, limit: 3 });
});
await step('the only parent deleting their account deletes the album for everyone', async () => {
  const invite = await post(`/api/albums/${album.id}/invites`, parent.secret, { name: 'Nan' });
  const nan = await post('/api/join', undefined, { token: invite.link.slice(invite.link.lastIndexOf('/') + 1) });
  const preview = await get('/api/account', parent.secret);
  assert.deepEqual(preview.albums, [{ id: album.id, name: 'Ours', role: 'admin', deletesAlbum: true, media: 7, people: 3 }]);
  assert.equal((await get('/api/account', nan.secret)).albums[0].deletesAlbum, false);
  assert.deepEqual(await del('/api/account', parent.secret), { deleted: true, albums: [album.id] });
  await get('/api/me', parent.secret, 401);
  await get('/api/me', nan.secret, 401);
  await post('/api/passkeys/login/options', undefined, undefined, 404);
});
await step('one network address can only start so many accounts in a day, and the whole server has a fuse', async () => {
  const from = (address) => ({ 'cf-connecting-ip': address });
  await post('/api/signup', undefined, { acceptedTerms: true, ...(await proof()) }, 201, from('203.0.113.7'));
  await post('/api/signup', undefined, { acceptedTerms: true, ...(await proof()) }, 201, from('203.0.113.7'));
  await post('/api/signup', undefined, { acceptedTerms: true, ...(await proof()) }, 403, from('203.0.113.7'));
  await post('/api/signup', undefined, { acceptedTerms: true, ...(await proof()) }, 201, from('203.0.113.8'));
  await post('/api/signup', undefined, { acceptedTerms: true, ...(await proof()) }, 201, from('203.0.113.9'));
  await post('/api/signup', undefined, { acceptedTerms: true, ...(await proof()) }, 201, from('203.0.113.10'));
  await post('/api/signup', undefined, { acceptedTerms: true, ...(await proof()) }, 503, from('203.0.113.11'));
});

console.log(`\n${passed} checks passed.`);
