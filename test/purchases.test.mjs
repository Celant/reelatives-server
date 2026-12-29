// Checks of paying for an album, against the pretend store. Start a server with:
//   PURCHASES=test ADMIN_TOKEN=test PUSH_URL=off node dist/server.mjs
// Usage: node test/purchases.test.mjs [serverUrl] [adminToken]
import assert from 'node:assert/strict';

const SERVER = (process.argv[2] ?? 'http://localhost:8787').replace(/\/$/, '');
const ADMIN = { 'x-admin-token': process.argv[3] ?? 'test' };
const DAY = 24 * 60 * 60 * 1000;

const api = (path, { method = 'GET', secret, body, headers = {} } = {}) =>
  fetch(SERVER + path, {
    method,
    headers: { ...(secret ? { authorization: `Bearer ${secret}` } : {}), ...(body !== undefined ? { 'content-type': 'application/json' } : {}), ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
const expectJson = async (res, status) => {
  const body = await res.json();
  assert.equal(res.status, status, `expected ${status}, got ${res.status}: ${JSON.stringify(body)}`);
  return body;
};
const get = async (path, secret, status = 200) => expectJson(await api(path, { secret }), status);
const post = async (path, secret, body, status = 201, headers) => expectJson(await api(path, { method: 'POST', secret, body: body ?? {}, headers }), status);
const tokenOf = (link) => link.slice(link.lastIndexOf('/') + 1);
const near = (actual, expected, what) => assert.ok(Math.abs(actual - expected) < 60_000, `${what}: expected about ${new Date(expected).toISOString()}, got ${new Date(actual).toISOString()}`);

let passed = 0;
async function step(name, fn) {
  await fn();
  passed++;
  console.log(`  ok  ${name}`);
}

console.log(`Testing ${SERVER}`);
const info = await get('/.well-known/reelatives');
assert.deepEqual(info.purchases, { monthly: 'plan_monthly', yearly: 'plan_yearly', gift: 'gift_year', stores: ['test'] }, 'start the server with PURCHASES=test');

const { link } = await post('/api/admin/owner-link', undefined, {}, 201, ADMIN);
const parent = await post('/api/join', undefined, { token: tokenOf(link), deviceName: 'Test' });
const run = Date.now();
const makeAlbum = async (name) => post('/api/albums', parent.secret, { name, myName: 'Alex', children: [], groups: [] });
const album = await makeAlbum('Purchases');
const other = await makeAlbum('Another');
const invite = await post(`/api/albums/${album.id}/invites`, parent.secret, { name: 'Grandma' });
const grandma = await post('/api/join', undefined, { token: tokenOf(invite.link), deviceName: 'Test' });
const buy = (who, albumId, body, status = 201) => post(`/api/albums/${albumId}/purchases`, who.secret, { store: 'test', ...body }, status);
const usage = async () => (await get(`/api/albums/${album.id}`, parent.secret)).usage;

await step('an album starts unpaid', async () => {
  const room = await usage();
  assert.equal(room.paidUntil, null);
  assert.equal(room.paid, false);
  assert.equal(room.renews, false);
});

await step('a purchase needs a known product, and a plan needs a parent', async () => {
  await buy(parent, album.id, { product: 'something_else', ref: `plan:30:${run}` }, 400);
  await buy(grandma, album.id, { product: 'plan_yearly', ref: `plan:365:${run}-g` }, 403);
  await buy(parent, album.id, { product: 'plan_yearly', ref: `gift:${run}-wrong` }, 400);
  await post(`/api/albums/${album.id}/purchases`, undefined, { store: 'test', product: 'gift_year', ref: `gift:${run}-anon` }, 401);
});

await step('a relative gives a year, and the parents are told who only if she says so', async () => {
  const given = await buy(grandma, album.id, { product: 'gift_year', ref: `gift:${run}-1`, named: true });
  assert.equal(given.usage, undefined, 'a relative is not shown what the album holds');
  near(given.paidUntil, Date.now() + 365 * DAY, 'paid until');
  const room = await usage();
  assert.equal(room.paid, true);
  assert.equal(room.renews, false);
  const recent = await get(`/api/albums/${album.id}/recent`, parent.secret);
  const gift = recent.entries.find((entry) => entry.type === 'gift');
  assert.equal(gift.by.name, 'Grandma');
  near(gift.until, Date.now() + 365 * DAY, 'gift until');
  const hers = await get(`/api/albums/${album.id}/recent`, grandma.secret);
  assert.equal(hers.entries.some((entry) => entry.type === 'gift'), false, 'only parents see gifts in Recent');
});

await step('sending the same purchase again changes nothing', async () => {
  const again = await buy(grandma, album.id, { product: 'gift_year', ref: `gift:${run}-1`, named: true }, 200);
  near(again.paidUntil, Date.now() + 365 * DAY, 'paid until');
});

await step('a purchase cannot be spent on a second album', async () => {
  await buy(parent, other.id, { product: 'gift_year', ref: `gift:${run}-1` }, 409);
});

await step('a second gift adds another year, and an unnamed one names nobody', async () => {
  const given = await buy(grandma, album.id, { product: 'gift_year', ref: `gift:${run}-2` });
  near(given.paidUntil, Date.now() + 730 * DAY, 'paid until');
  const recent = await get(`/api/albums/${album.id}/recent`, parent.secret);
  const gifts = recent.entries.filter((entry) => entry.type === 'gift');
  assert.equal(gifts.length, 2);
  assert.equal(gifts.filter((entry) => entry.by === null).length, 1);
});

await step('a plan pays for an album and renews', async () => {
  const taken = await buy(parent, other.id, { product: 'plan_monthly', ref: `plan:30:${run}` });
  assert.equal(taken.usage.paid, true);
  assert.equal(taken.usage.renews, true);
  near(taken.usage.paidUntil, Date.now() + 30 * DAY, 'paid until');
  const again = await buy(parent, other.id, { product: 'plan_monthly', ref: `plan:30:${run}` }, 200);
  assert.equal(again.usage.renews, true);
});

await step('the person paying for a plan is told so before deleting their account', async () => {
  const preview = await get('/api/account', parent.secret);
  assert.deepEqual(preview.plans, [{ albumId: other.id, albumName: 'Another', store: 'test' }]);
  assert.deepEqual((await get('/api/account', grandma.secret)).plans, []);
});

await step('a gift on top of a plan starts when the plan’s paid time ends', async () => {
  const given = await buy(parent, other.id, { product: 'gift_year', ref: `gift:${run}-3` });
  near(given.usage.paidUntil, Date.now() + 395 * DAY, 'paid until');
});

await step('a plan that has run out leaves the album unpaid, with nothing deleted', async () => {
  const third = await makeAlbum('Lapsed');
  const taken = await buy(parent, third.id, { product: 'plan_yearly', ref: `plan:-1:${run}` });
  assert.equal(taken.usage.paid, false);
  assert.equal(taken.usage.renews, false);
  near(taken.usage.paidUntil, Date.now() - DAY, 'paid until');
});

console.log(`${passed} checks passed`);
