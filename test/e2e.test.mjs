// End-to-end checks of a running server, whichever way it is run.
// Usage: node test/e2e.test.mjs [serverUrl] [adminToken]
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { createHash, createSign, generateKeyPairSync, randomBytes } from 'node:crypto';

const SERVER = (process.argv[2] ?? 'http://localhost:8787').replace(/\/$/, '');
const ADMIN_TOKEN = process.argv[3] ?? process.env.ADMIN_TOKEN ?? 'dev-admin-token';
const MIB = 1024 * 1024;

const b64url = (buf) => Buffer.from(buf).toString('base64url');
const sha256 = (data) => createHash('sha256').update(data).digest();

function api(path, { method = 'GET', secret, body, headers = {}, raw } = {}) {
  return fetch(path.startsWith('http') ? path : SERVER + path, {
    method,
    headers: {
      ...(secret ? { authorization: `Bearer ${secret}` } : {}),
      ...(body !== undefined && !raw ? { 'content-type': 'application/json' } : {}),
      ...headers,
    },
    body: body === undefined ? undefined : raw ? body : JSON.stringify(body),
  });
}
const expectJson = async (res, status) => {
  const body = await res.json();
  assert.equal(res.status, status, `expected ${status}, got ${res.status}: ${JSON.stringify(body)}`);
  return body;
};
const get = async (path, secret, status = 200) => expectJson(await api(path, { secret }), status);
const post = async (path, secret, body, status = 201) => expectJson(await api(path, { method: 'POST', secret, body: body ?? {} }), status);
const tokenOf = (link) => link.slice(link.lastIndexOf('/') + 1);

let passed = 0;
async function step(name, fn) {
  await fn();
  passed++;
  console.log(`  ok  ${name}`);
}

console.log(`Testing ${SERVER}`);

// ---------- Discovery and pages ----------
let info;
await step('discovery endpoint describes the server', async () => {
  info = await get('/.well-known/reelatives');
  assert.equal(info.product, 'reelatives');
  assert.equal(info.apiLevel, 1);
  assert.ok(info.linkHost);
});
await step('app-link files, the invite page and the pick-up page are served', async () => {
  const aasa = await get('/.well-known/apple-app-site-association');
  assert.equal(aasa.applinks.details[0].components[0]['/'], '/join');
  assert.ok(aasa.webcredentials.apps[0].endsWith('io.outpostgroup.reelatives'));
  await get('/.well-known/assetlinks.json');
  for (const path of ['/join', '/pickup']) {
    const page = await api(path);
    assert.equal(page.status, 200);
    assert.match(await page.text(), /reelatives:\/\/join#/);
  }
});

// ---------- The owner ----------
let owner;
await step('an owner link needs the admin token', async () => {
  await expectJson(await api('/api/admin/owner-link', { method: 'POST', headers: { 'x-admin-token': 'wrong' } }), 403);
});
await step('the owner link sets up the person who runs the server, once', async () => {
  const { link } = await expectJson(await api('/api/admin/owner-link', { method: 'POST', headers: { 'x-admin-token': ADMIN_TOKEN } }), 201);
  assert.ok(link.startsWith(`https://${info.linkHost}/join#`), link);
  const token = tokenOf(link);
  assert.equal((await get(`/api/invites/${token}`)).kind, 'owner');
  owner = await post('/api/join', undefined, { token, deviceName: 'Test phone' });
  assert.ok(owner.secret.length >= 43);
  await post('/api/join', undefined, { token }, 410);
  await get(`/api/invites/${token}`, undefined, 410);
});
await step('once claimed, the front page no longer offers the server to visitors', async () => {
  const front = await (await api('/')).text();
  assert.doesNotMatch(front, /join#/);
});
await step('the device secret signs in; anything else is rejected', async () => {
  const me = await get('/api/me', owner.secret);
  assert.equal(me.account.id, owner.accountId);
  assert.equal(me.account.isOwner, true);
  assert.equal(me.account.canCreateAlbums, true);
  await get('/api/me', undefined, 401);
  await get('/api/me', 'not-a-real-secret', 401);
  await post('/api/albums', undefined, { name: 'X', myName: 'Y' }, 401);
});
await step('strangers cannot start an album on a server that is not open', async () => {
  if (info.openSignup) return;
  await post('/api/signup', undefined, {}, 403);
});

// ---------- An album ----------
let album;
const groupId = (name) => album.groups.find((group) => group.name === name).id;
await step('creating an album sets up its children and groups in one go', async () => {
  await post('/api/albums', owner.secret, { name: 'Carter family', myName: 'Robin', children: [{ nickname: 'Mia', birthday: '2024-09-04', dueDate: '2027-03' }] }, 400);
  album = await post('/api/albums', owner.secret, {
    name: 'Carter family',
    myName: 'Robin',
    houseRules: 'Please don’t post these photos anywhere else.',
    children: [{ nickname: 'Mia', birthday: '2024-09-04' }, { nickname: 'Baby', dueDate: '2027-03' }],
    groups: ['Mum’s side', 'Dad’s side'],
  });
  assert.deepEqual(album.children.map((child) => [child.nickname, child.birthday, child.dueDate]), [['Mia', '2024-09-04', null], ['Baby', null, '2027-03']]);
  // There is no built-in group: "everyone" is who a photo is shared with, not something people belong to.
  assert.deepEqual(album.groups.map((group) => group.name), ['Mum’s side', 'Dad’s side']);
  assert.deepEqual(album.keepApart, []);
  assert.deepEqual([album.me.name, album.me.role, album.me.canUpload], ['Robin', 'admin', true]);
  const me = await get('/api/me', owner.secret);
  assert.ok(me.albums.some((entry) => entry.id === album.id && entry.name === 'Carter family'));
});
await step('children can be added, corrected and removed', async () => {
  let detail = await post(`/api/albums/${album.id}/children`, owner.secret, { nickname: 'Tom' });
  const tom = detail.children.find((child) => child.nickname === 'Tom');
  detail = await expectJson(await api(`/api/albums/${album.id}/children/${tom.id}`, { method: 'PATCH', secret: owner.secret, body: { nickname: 'Tommy', birthday: '2022-01-15' } }), 200);
  assert.equal(detail.children.find((child) => child.id === tom.id).birthday, '2022-01-15');
  detail = await expectJson(await api(`/api/albums/${album.id}/children/${tom.id}`, { method: 'DELETE', secret: owner.secret }), 200);
  assert.equal(detail.children.length, 2);
});

// ---------- Invites ----------
const invite = (body) => post(`/api/albums/${album.id}/invites`, owner.secret, body);
const joinAs = async (inviteBody, joinBody = {}) => {
  const created = await invite(inviteBody);
  const session = await post('/api/join', undefined, { token: tokenOf(created.link), deviceName: 'Test phone', ...joinBody });
  return { ...session, memberId: created.memberId };
};
let june;
await step('an invite says who it is from and what the house rules are, before joining', async () => {
  const created = await invite({ name: 'Grandma June', groupIds: [groupId('Mum’s side')] });
  const preview = await get(`/api/invites/${tokenOf(created.link)}`);
  assert.deepEqual(
    [preview.kind, preview.invitedBy, preview.albumName, preview.memberName, preview.returning],
    ['member', 'Robin', 'Carter family', 'Grandma June', false],
  );
  assert.match(preview.houseRules, /anywhere else/);
  assert.equal(preview.albumId, album.id);
  june = { ...(await post('/api/join', undefined, { token: tokenOf(created.link), deviceName: 'iPhone' })), memberId: created.memberId };
  assert.equal(june.albumId, album.id);
  await post('/api/join', undefined, { token: tokenOf(created.link) }, 410);
});
let pete;
await step('an invite with no name lets the person name themselves', async () => {
  const created = await invite({ groupIds: [groupId('Dad’s side')] });
  const token = tokenOf(created.link);
  assert.equal((await get(`/api/invites/${token}`)).memberName, null);
  await post('/api/join', undefined, { token }, 400);
  pete = { ...(await post('/api/join', undefined, { token, name: '  Grandad Pete  ', deviceName: 'Pixel 8' })), memberId: created.memberId };
  const detail = await get(`/api/albums/${album.id}`, pete.secret);
  assert.deepEqual([detail.me.name, detail.me.role, detail.me.canUpload, detail.me.canComment], ['Grandad Pete', 'member', false, true]);
});
await step('a parent sees every member and the state of each invite', async () => {
  const pending = await invite({ name: 'Aunt Priya' });
  const { members } = await get(`/api/albums/${album.id}/members`, owner.secret);
  const byName = Object.fromEntries(members.map((member) => [member.name, member]));
  assert.deepEqual([byName['Grandma June'].joined, byName['Grandma June'].deviceName], [true, 'iPhone']);
  assert.equal(byName['Aunt Priya'].joined, false);
  assert.equal(byName.Robin.isMe, true);
  await expectJson(await api(`/api/albums/${album.id}/members/${pending.memberId}`, { method: 'DELETE', secret: owner.secret }), 200);
  await get(`/api/invites/${tokenOf(pending.link)}`, undefined, 404);
});

// ---------- Who sees whom ----------
const names = async (secret) => (await get(`/api/albums/${album.id}/members`, secret)).members.map((member) => member.name).sort();
const keepApart = async (a, b, as = owner.secret, status = 201) => post(`/api/albums/${album.id}/keep-apart`, as, { a: a.map((person) => person.memberId), b: b.map((person) => person.memberId) }, status);
let alex, sam;
await step('everyone sees everyone, and only parents know that groups exist', async () => {
  alex = await joinAs({ name: 'Alex' });
  sam = await joinAs({ name: 'Cousin Sam', groupIds: [groupId('Mum’s side')] });
  const all = ['Alex', 'Cousin Sam', 'Grandad Pete', 'Grandma June', 'Robin'];
  for (const person of [june, pete, alex, sam, owner]) assert.deepEqual(await names(person.secret), all);

  // June and Sam are both in Mum's side, and neither is told so, nor that groups exist.
  const seenByJune = await get(`/api/albums/${album.id}/members`, june.secret);
  assert.ok(seenByJune.members.every((member) => member.groupIds.length === 0));
  assert.equal(seenByJune.members[0].deviceName, undefined);
  const detail = await get(`/api/albums/${album.id}`, june.secret);
  assert.deepEqual([detail.groups, detail.keepApart], [[], undefined]);
  const seenByOwner = await get(`/api/albums/${album.id}/members`, owner.secret);
  assert.deepEqual(seenByOwner.members.find((member) => member.id === sam.memberId).groupIds, [groupId('Mum’s side')]);
});
await step('a parent keeps people apart, and neither side can tell', async () => {
  const detail = await keepApart([june], [pete, alex]);
  assert.deepEqual(detail.keepApart.map((rule) => [rule.a, rule.b]), [[[june.memberId], [pete.memberId, alex.memberId]]]);
  assert.deepEqual(await names(june.secret), ['Cousin Sam', 'Grandma June', 'Robin']);
  assert.deepEqual(await names(pete.secret), ['Alex', 'Cousin Sam', 'Grandad Pete', 'Robin']);
  assert.deepEqual(await names(alex.secret), ['Alex', 'Cousin Sam', 'Grandad Pete', 'Robin']);
  assert.deepEqual(await names(sam.secret), ['Alex', 'Cousin Sam', 'Grandad Pete', 'Grandma June', 'Robin']);
  assert.equal((await get(`/api/albums/${album.id}`, june.secret)).keepApart, undefined);

  // Parents are never kept apart from anyone; a rule needs two different, non-empty sides.
  await post(`/api/albums/${album.id}/keep-apart`, owner.secret, { a: [album.me.id], b: [june.memberId] }, 400);
  await keepApart([june], [june], owner.secret, 400);
  await keepApart([june], [], owner.secret, 400);
  await keepApart([sam], [alex], june.secret, 403);

  const rule = detail.keepApart[0].id;
  await expectJson(await api(`/api/albums/${album.id}/keep-apart/${rule}`, { method: 'DELETE', secret: june.secret }), 403);
  const after = await expectJson(await api(`/api/albums/${album.id}/keep-apart/${rule}`, { method: 'DELETE', secret: owner.secret }), 200);
  assert.deepEqual(after.keepApart, []);
  assert.equal((await names(june.secret)).length, 5);
  // A rule can be changed in place.
  const again = await keepApart([june], [alex]);
  const edited = await expectJson(await api(`/api/albums/${album.id}/keep-apart/${again.keepApart[0].id}`, { method: 'PUT', secret: owner.secret, body: { a: [june.memberId], b: [pete.memberId] } }), 200);
  assert.deepEqual(edited.keepApart.map((entry) => [entry.a, entry.b]), [[[june.memberId], [pete.memberId]]]);
  assert.deepEqual(await names(alex.secret), ['Alex', 'Cousin Sam', 'Grandad Pete', 'Grandma June', 'Robin']);
  await expectJson(await api(`/api/albums/${album.id}/keep-apart/${again.keepApart[0].id}`, { method: 'PUT', secret: owner.secret, body: { a: [june.memberId], b: [] } }), 400);
});
await step('a parent moves someone between the groups the parent is in', async () => {
  const setGroups = async (as, memberId, groupIds, status = 200) => expectJson(await api(`/api/albums/${album.id}/members/${memberId}/groups`, { method: 'PUT', secret: as, body: { groupIds } }), status);
  const groupsOf = async (person) => (await get(`/api/albums/${album.id}/members`, owner.secret)).members.find((member) => member.id === person.memberId).groupIds;
  await setGroups(owner.secret, alex.memberId, [groupId('Mum’s side'), groupId('Dad’s side')]);
  assert.deepEqual((await groupsOf(alex)).sort(), [groupId('Mum’s side'), groupId('Dad’s side')].sort());
  await setGroups(owner.secret, alex.memberId, []);
  assert.deepEqual(await groupsOf(alex), []);
  await setGroups(june.secret, alex.memberId, [groupId('Mum’s side')], 403);
  await setGroups(owner.secret, alex.memberId, ['no-such-group'], 400);
  await setGroups(owner.secret, 'no-such-member', [], 404);
});
await step('a parent renames anyone, and an invite renamed before use passes the new name on', async () => {
  const rename = async (as, memberId, name, status = 200) => expectJson(await api(`/api/albums/${album.id}/members/${memberId}`, { method: 'PATCH', secret: as, body: { name } }), status);
  assert.equal((await rename(owner.secret, alex.memberId, '  Uncle Alex  ')).name, 'Uncle Alex');
  assert.equal((await get(`/api/albums/${album.id}`, alex.secret)).me.name, 'Uncle Alex');
  await rename(owner.secret, album.me.id, 'Robin C');
  assert.equal((await get(`/api/albums/${album.id}`, owner.secret)).me.name, 'Robin C');
  await rename(owner.secret, alex.memberId, '   ', 400);
  await rename(june.secret, alex.memberId, 'Not allowed', 403);
  await rename(owner.secret, 'no-such-member', 'X', 404);

  const pending = await invite({ name: 'Aunt Pirya' });
  await rename(owner.secret, pending.memberId, 'Aunt Priya');
  assert.equal((await get(`/api/invites/${tokenOf(pending.link)}`)).memberName, 'Aunt Priya');
  await expectJson(await api(`/api/albums/${album.id}/members/${pending.memberId}`, { method: 'DELETE', secret: owner.secret }), 200);
  await rename(owner.secret, alex.memberId, 'Alex');
  await rename(owner.secret, album.me.id, 'Robin');
});
await step('only parents can invite, and an album is invisible from outside', async () => {
  await post(`/api/albums/${album.id}/invites`, june.secret, { name: 'X' }, 403);
  const other = await post('/api/albums', owner.secret, { name: 'Second album', myName: 'Robin', groups: ['Elsewhere'] });
  await get(`/api/albums/${other.id}`, june.secret, 404);
  await get(`/api/albums/${other.id}/members`, june.secret, 404);
  await post(`/api/albums/${album.id}/invites`, owner.secret, { name: 'X', groupIds: [other.groups[0].id] }, 400);
});

// ---------- Getting back in, and being removed ----------
await step('a parent can send a member a new link that signs the same person back in', async () => {
  const { link } = await post(`/api/albums/${album.id}/members/${june.memberId}/link`, owner.secret);
  assert.equal((await get(`/api/invites/${tokenOf(link)}`)).returning, true);
  const again = await post('/api/join', undefined, { token: tokenOf(link), deviceName: 'New iPhone' });
  assert.equal(again.accountId, june.accountId);
  assert.notEqual(again.secret, june.secret);
  assert.equal((await get(`/api/albums/${album.id}`, again.secret)).me.name, 'Grandma June');
});
await step('one parent cannot mint a sign-in link for another', async () => {
  const coParent = await joinAs({ name: 'Sam', role: 'admin' });
  assert.equal((await get(`/api/albums/${album.id}`, coParent.secret)).me.role, 'admin');
  await post(`/api/albums/${album.id}/members/${coParent.memberId}/link`, owner.secret, undefined, 403);
  await expectJson(await api(`/api/albums/${album.id}/members/${coParent.memberId}`, { method: 'DELETE', secret: owner.secret }), 403);
});
await step('removing a member signs their devices out', async () => {
  await expectJson(await api(`/api/albums/${album.id}/members/${pete.memberId}`, { method: 'DELETE', secret: owner.secret }), 200);
  await get('/api/me', pete.secret, 401);
  // The rule that kept him and June apart has nobody left on one side, so it goes too.
  assert.deepEqual((await get(`/api/albums/${album.id}`, owner.secret)).keepApart, []);
});
await step('signing out ends that device and leaves the others signed in', async () => {
  const { link } = await expectJson(await api('/api/admin/owner-link', { method: 'POST', headers: { 'x-admin-token': ADMIN_TOKEN } }), 201);
  const second = await post('/api/join', undefined, { token: tokenOf(link), deviceName: 'Old phone' });
  assert.equal(second.accountId, owner.accountId);
  await post('/api/signout', second.secret, undefined, 200);
  await get('/api/me', second.secret, 401);
  await get('/api/me', owner.secret);
});

// ---------- Resumable upload ----------
const secret = june.secret;
const file = randomBytes(20 * MIB + 12345); // three parts at 8 MiB: 8 + 8 + remainder
let upload;
const partBytes = (n) => file.subarray((n - 1) * upload.partSize, Math.min(n * upload.partSize, file.length));
const partUrl = (n) => `${SERVER}/api/uploads/${upload.id}/parts/${n}`;
const putPart = (url, bytes) => api(url, { method: 'PUT', secret, body: bytes, raw: true });

await step('an upload is split into fixed-size parts, and the server says where to send each', async () => {
  upload = await post('/api/uploads', secret, { size: file.length, contentType: 'video/mp4' });
  assert.equal(upload.partSize, 8 * MIB);
  assert.equal(upload.partCount, 3);
  assert.deepEqual(upload.targets.map((target) => [target.part, target.auth]), [[1, true], [2, true], [3, true]]);
  assert.ok(upload.targets[0].url.endsWith(`/api/uploads/${upload.id}/parts/1`));
});
await step('a part of the wrong size is refused', async () => {
  await expectJson(await putPart(partUrl(1), file.subarray(0, 1000)), 400);
});
await step('completing early is refused', async () => {
  await expectJson(await putPart(upload.targets[0].url, partBytes(1)), 200);
  await post(`/api/uploads/${upload.id}/complete`, secret, undefined, 409);
});
await step('after an interruption the server reports which parts it holds and which it still wants', async () => {
  const status = await get(`/api/uploads/${upload.id}`, secret);
  assert.deepEqual(status.uploadedParts, [1]);
  assert.deepEqual(status.targets.map((target) => target.part), [2, 3]);
  assert.equal(status.completed, false);
});
await step('the remaining parts can be sent in any order, and re-sent', async () => {
  await expectJson(await putPart(partUrl(3), partBytes(3)), 200);
  await expectJson(await putPart(partUrl(2), partBytes(2)), 200);
  await expectJson(await putPart(partUrl(2), partBytes(2)), 200);
  const done = await post(`/api/uploads/${upload.id}/complete`, secret, undefined, 200);
  assert.equal(done.size, file.length);
});
await step('the stored file is byte-for-byte what was sent', async () => {
  const res = await api(`/api/uploads/${upload.id}/file`, { secret });
  assert.equal(res.status, 200);
  const stored = Buffer.from(await res.arrayBuffer());
  assert.equal(sha256(stored).toString('hex'), sha256(file).toString('hex'));
});
await step('byte ranges work, for video seeking', async () => {
  const res = await api(`/api/uploads/${upload.id}/file`, { secret, headers: { range: 'bytes=1000-1999' } });
  assert.equal(res.status, 206);
  assert.equal(res.headers.get('content-range'), `bytes 1000-1999/${file.length}`);
  assert.ok(Buffer.from(await res.arrayBuffer()).equals(file.subarray(1000, 2000)));
  const tail = await api(`/api/uploads/${upload.id}/file`, { secret, headers: { range: 'bytes=-500' } });
  assert.ok(Buffer.from(await tail.arrayBuffer()).equals(file.subarray(file.length - 500)));
});
await step('a file can only be fetched by whoever uploaded it, until albums hold photos', async () => {
  await get(`/api/uploads/${upload.id}/file`, undefined, 401);
  await get(`/api/uploads/${upload.id}/file`, owner.secret, 404);
});

// ---------- Photos, and who sees them ----------
// A fixture family with awkward overlaps. Robin (the owner) is in every group. The second parent
// is in no group at all: being a parent must not open one. Mum's side and Dad's side are kept
// apart, and the family friend from both.
const smallUpload = async (as, contentType) => {
  const bytes = randomBytes(2048);
  const created = await post('/api/uploads', as, { size: bytes.length, contentType });
  await expectJson(await api(created.targets[0].url, { method: 'PUT', secret: as, body: bytes, raw: true }), 200);
  await post(`/api/uploads/${created.id}/complete`, as, undefined, 200);
  return { id: created.id, bytes };
};
const addMedia = async (as, extra = {}, status = 201) => {
  const kind = extra.kind ?? 'photo';
  const stored = await smallUpload(as, kind === 'video' ? 'video/mp4' : 'image/jpeg');
  const thumb = await smallUpload(as, 'image/jpeg');
  const body = { kind, width: 4000, height: 3000, fileUploadId: stored.id, thumbUploadId: thumb.id, ...extra };
  return { ...(await post(`/api/albums/${album.id}/media`, as, body, status)), body, bytes: stored.bytes, thumbBytes: thumb.bytes };
};
const timeline = (as, query = '') => get(`/api/albums/${album.id}/media${query}`, as);
const sees = async (as, item) => (await timeline(as)).items.some((entry) => entry.id === item.id);
const whoSees = async (item, people) => Object.fromEntries(await Promise.all(Object.entries(people).map(async ([name, person]) => [name, await sees(person.secret, item)])));

const parent2 = await joinAs({ name: 'Second parent', role: 'admin' });
const mum = await joinAs({ name: 'Nana Mum', groupIds: [groupId('Mum’s side')], canUpload: true });
const dad = await joinAs({ name: 'Grandpa Dad', groupIds: [groupId('Dad’s side')] });
const friend = await joinAs({ name: 'Family friend', canUpload: true });
const everyone = { owner, parent2, mum, dad, friend };
await keepApart([mum, june], [dad, friend]);
await keepApart([dad], [friend]);
let forAll, forMums, forParents, fromMum;

await step('adding a photo needs permission, finished uploads, and files of the right kind', async () => {
  await post(`/api/albums/${album.id}/media`, dad.secret, { kind: 'photo', width: 1, height: 1 }, 403);
  await post(`/api/albums/${album.id}/media`, owner.secret, { kind: 'photo', width: 1, height: 1, fileUploadId: 'nope', thumbUploadId: 'nope' }, 400);
  const unfinished = await post('/api/uploads', owner.secret, { size: 10, contentType: 'image/jpeg' });
  const thumb = await smallUpload(owner.secret, 'image/jpeg');
  await post(`/api/albums/${album.id}/media`, owner.secret, { kind: 'photo', width: 1, height: 1, fileUploadId: unfinished.id, thumbUploadId: thumb.id }, 409);
  const video = await smallUpload(owner.secret, 'video/mp4');
  await post(`/api/albums/${album.id}/media`, owner.secret, { kind: 'photo', width: 1, height: 1, fileUploadId: video.id, thumbUploadId: thumb.id }, 400);
  // Someone else's upload cannot be claimed.
  await post(`/api/albums/${album.id}/media`, friend.secret, { kind: 'photo', width: 1, height: 1, fileUploadId: thumb.id, thumbUploadId: thumb.id }, 400);
});
await step('a photo shared with everyone reaches everyone, and its files come back intact', async () => {
  forAll = await addMedia(owner.secret, { caption: '  First steps  ', takenAt: Date.UTC(2026, 10, 2) });
  assert.deepEqual([forAll.caption, forAll.kind, forAll.mine, forAll.addedBy.name, forAll.audience], ['First steps', 'photo', true, 'Robin', 'everyone']);
  assert.deepEqual(await whoSees(forAll, everyone), { owner: true, parent2: true, mum: true, dad: true, friend: true });
  const stored = await api(forAll.file, { secret: dad.secret });
  assert.ok(Buffer.from(await stored.arrayBuffer()).equals(forAll.bytes));
  const thumb = await api(forAll.thumb, { secret: dad.secret });
  assert.ok(Buffer.from(await thumb.arrayBuffer()).equals(forAll.thumbBytes));
  assert.equal(thumb.headers.get('content-type'), 'image/jpeg');
  await get(forAll.file, undefined, 401);
  // What a viewer is told about someone else's photo does not include who else it is shared with.
  const seenByDad = (await timeline(dad.secret)).items.find((entry) => entry.id === forAll.id);
  assert.deepEqual([seenByDad.mine, seenByDad.canDelete, seenByDad.audience, seenByDad.groupIds], [false, false, undefined, undefined]);
});
await step('a photo shared with a group reaches only that group: being a parent does not open it', async () => {
  forMums = await addMedia(owner.secret, { audience: 'groups', groupIds: [groupId('Mum’s side')], takenAt: Date.UTC(2026, 10, 3) });
  assert.deepEqual(forMums.groupIds, [groupId('Mum’s side')]);
  assert.deepEqual(await whoSees(forMums, { ...everyone, june }), { owner: true, parent2: false, mum: true, dad: false, friend: false, june: true });
  for (const outsider of [parent2, dad, friend]) {
    await get(`/api/media/${forMums.id}`, outsider.secret, 404);
    await get(forMums.file, outsider.secret, 404);
    await get(forMums.thumb, outsider.secret, 404);
    await expectJson(await api(`/api/media/${forMums.id}`, { method: 'DELETE', secret: outsider.secret }), 404);
  }
});
await step('a photo for parents only reaches the parents', async () => {
  forParents = await addMedia(owner.secret, { audience: 'admins', takenAt: Date.UTC(2026, 10, 4) });
  assert.deepEqual(await whoSees(forParents, everyone), { owner: true, parent2: true, mum: false, dad: false, friend: false });
});
const change = async (as, item, body, status = 200) => expectJson(await api(`/api/media/${item.id}`, { method: 'PATCH', secret: as, body }), status);
await step('what a relative adds goes to the parents, until a parent shares it', async () => {
  // Whatever a relative asks for, it starts with the parents alone.
  fromMum = await addMedia(mum.secret, { audience: 'everyone', takenAt: Date.UTC(2026, 10, 5) });
  assert.deepEqual([fromMum.audience, fromMum.canChangeAudience, fromMum.canEditCaption], [undefined, false, true]);
  assert.deepEqual(await whoSees(fromMum, everyone), { owner: true, parent2: true, mum: true, dad: false, friend: false });
  const held = await addMedia(mum.secret, { audience: 'groups', groupIds: [groupId('Mum’s side')] });
  assert.equal(await sees(june.secret, held), false);
  await change(mum.secret, held, { audience: 'everyone' }, 403);

  // Either parent can pass it on, to everyone or to a group that parent is in.
  const seenByParent = (await timeline(parent2.secret)).items.find((entry) => entry.id === held.id);
  assert.deepEqual([seenByParent.audience, seenByParent.canChangeAudience, seenByParent.canEditCaption], ['admins', true, false]);
  await change(parent2.secret, held, { caption: 'Not mine to reword' }, 403);
  await change(parent2.secret, held, { audience: 'everyone' });
  assert.deepEqual(await whoSees(held, everyone), { owner: true, parent2: true, mum: true, dad: true, friend: true });
  await change(owner.secret, held, { audience: 'groups', groupIds: [groupId('Mum’s side')] });
  assert.deepEqual(await whoSees(held, { ...everyone, june }), { owner: true, parent2: false, mum: true, dad: false, friend: false, june: true });
});
await step('parents are told what is waiting for them, until one of them decides', async () => {
  const waitingFor = async (as) => (await get(`/api/albums/${album.id}`, as)).waiting;
  const before = await waitingFor(owner.secret);
  const first = await addMedia(mum.secret);
  const second = await addMedia(mum.secret);
  assert.equal(await waitingFor(owner.secret), before + 2);
  assert.equal(await waitingFor(mum.secret), undefined);
  const listed = (await timeline(parent2.secret, '?waiting=1')).items;
  assert.ok(listed.every((entry) => entry.waiting) && [first, second].every((item) => listed.some((entry) => entry.id === item.id)));
  assert.equal((await timeline(mum.secret)).items.find((entry) => entry.id === first.id).waiting, undefined);
  // A parent's own photo never waits. Sharing one on, or choosing to keep it, settles it.
  assert.equal((await addMedia(owner.secret, { audience: 'admins' })).waiting, false);
  await change(owner.secret, first, { audience: 'everyone' });
  await change(parent2.secret, second, { audience: 'admins' });
  assert.equal(await waitingFor(owner.secret), before);
  assert.equal(await sees(dad.secret, second), false);
});
await step('a parent renames and deletes their groups; what only that group saw falls back to the parents', async () => {
  const made = await post(`/api/albums/${album.id}/groups`, owner.secret, { name: 'Freinds' });
  const group = made.groups.find((entry) => entry.name === 'Freinds');
  const path = `/api/albums/${album.id}/groups/${group.id}`;
  const renamed = await expectJson(await api(path, { method: 'PATCH', secret: owner.secret, body: { name: ' Friends ' } }), 200);
  assert.ok(renamed.groups.some((entry) => entry.id === group.id && entry.name === 'Friends'));
  await expectJson(await api(path, { method: 'PATCH', secret: owner.secret, body: { name: '' } }), 400);
  // The second parent is not in it, so for them it does not exist. Nor for a relative.
  await expectJson(await api(path, { method: 'PATCH', secret: parent2.secret, body: { name: 'Mine' } }), 404);
  await expectJson(await api(path, { method: 'DELETE', secret: mum.secret }), 403);

  await expectJson(await api(`/api/albums/${album.id}/members/${friend.memberId}/groups`, { method: 'PUT', secret: owner.secret, body: { groupIds: [group.id] } }), 200);
  const onlyFriends = await addMedia(owner.secret, { audience: 'groups', groupIds: [group.id] });
  const both = await addMedia(owner.secret, { audience: 'groups', groupIds: [group.id, groupId('Mum’s side')] });
  assert.deepEqual(await whoSees(onlyFriends, { friend, mum }), { friend: true, mum: false });
  const after = await expectJson(await api(path, { method: 'DELETE', secret: owner.secret }), 200);
  assert.ok(!after.groups.some((entry) => entry.id === group.id));
  assert.deepEqual(await whoSees(onlyFriends, { friend, mum, parent2 }), { friend: false, mum: false, parent2: true });
  assert.deepEqual(await whoSees(both, { friend, mum, parent2 }), { friend: false, mum: true, parent2: false });
});
await step('a photo carries a name only for people who can see that person', async () => {
  const shared = await addMedia(mum.secret, { takenAt: Date.UTC(2026, 10, 6) });
  await change(owner.secret, shared, { audience: 'everyone' });
  const by = async (as) => (await timeline(as)).items.find((entry) => entry.id === shared.id).addedBy;
  assert.equal((await by(june.secret)).name, 'Nana Mum');
  assert.equal((await by(owner.secret)).name, 'Nana Mum');
  // The friend and Dad can see the photo, but are kept apart from the person who added it.
  assert.equal(await by(friend.secret), null);
  assert.equal(await by(dad.secret), null);
});
await step('the timeline is newest first by when a photo was taken, a page at a time', async () => {
  const all = (await timeline(owner.secret)).items;
  assert.deepEqual(all.map((entry) => entry.takenAt), [...all.map((entry) => entry.takenAt)].sort((a, b) => b - a));
  const seen = [];
  let next = '';
  do {
    const page = await timeline(owner.secret, `?limit=2${next ? `&before=${next}` : ''}`);
    assert.ok(page.items.length <= 2);
    seen.push(...page.items.map((entry) => entry.id));
    next = page.next;
  } while (next);
  assert.deepEqual(seen, all.map((entry) => entry.id));
});
await step('a date in the future is pulled back, so nothing sticks to the top', async () => {
  const item = await addMedia(friend.secret, { takenAt: Date.UTC(2040, 0, 1) });
  assert.ok(item.takenAt < Date.now() + 2 * 24 * 60 * 60 * 1000);
});
await step('sending the same file again returns the same photo, and uploads cannot be reused', async () => {
  const again = await post(`/api/albums/${album.id}/media`, owner.secret, forAll.body, 200);
  assert.equal(again.id, forAll.id);
  const other = await smallUpload(owner.secret, 'image/jpeg');
  await post(`/api/albums/${album.id}/media`, owner.secret, { ...forAll.body, fileUploadId: other.id }, 409);
});
await step('a video keeps its length', async () => {
  const video = await addMedia(owner.secret, { kind: 'video', width: 1920, height: 1080, durationMs: 12_500 });
  assert.deepEqual([video.kind, video.durationMs], ['video', 12_500]);
  const part = await api(video.file, { secret: friend.secret, headers: { range: 'bytes=0-99' } });
  assert.deepEqual([part.status, part.headers.get('content-type'), (await part.arrayBuffer()).byteLength], [206, 'video/mp4', 100]);
});
await step('whoever added a photo can reword it; a parent who can see it changes who sees it', async () => {
  const item = await addMedia(owner.secret, { caption: 'Before', audience: 'groups', groupIds: [groupId('Mum’s side')] });
  assert.equal(item.canEdit, true);
  assert.equal((await timeline(mum.secret)).items.find((entry) => entry.id === item.id).canEdit, false);
  await change(mum.secret, item, { caption: 'Mine now' }, 403);
  // Someone who cannot see it learns nothing, a second parent included.
  await change(dad.secret, item, { caption: 'Mine now' }, 404);
  await change(parent2.secret, item, { audience: 'everyone' }, 404);

  const reworded = await change(owner.secret, item, { caption: '  After  ' });
  assert.deepEqual([reworded.caption, reworded.audience, reworded.groupIds], ['After', 'groups', [groupId('Mum’s side')]]);
  assert.deepEqual(await whoSees(item, { mum, dad, parent2 }), { mum: true, dad: false, parent2: false });

  const moved = await change(owner.secret, item, { audience: 'groups', groupIds: [groupId('Dad’s side')] });
  assert.deepEqual([moved.caption, moved.groupIds], ['After', [groupId('Dad’s side')]]);
  assert.deepEqual(await whoSees(item, { mum, dad, parent2 }), { mum: false, dad: true, parent2: false });

  await change(owner.secret, item, { audience: 'admins' });
  assert.deepEqual(await whoSees(item, { mum, dad, parent2 }), { mum: false, dad: false, parent2: true });
  await change(owner.secret, item, { audience: 'everyone', caption: '' });
  assert.deepEqual(await whoSees(item, { mum, dad, friend }), { mum: true, dad: true, friend: true });

  await change(owner.secret, item, {}, 400);
  await change(owner.secret, item, { audience: 'groups', groupIds: [] }, 400);
  await change(owner.secret, item, { audience: 'nobody' }, 400);
  // A group you are not in cannot be chosen: the second parent is in none.
  await change(parent2.secret, item, { audience: 'groups', groupIds: [groupId('Mum’s side')] }, 400);
});

// ---------- Comments and reactions, and who sees them ----------
const activity = (as, item, status = 200) => get(`/api/media/${item.id}/activity`, as, status);
const comment = (as, item, body, parentId, status = 201) => post(`/api/media/${item.id}/comments`, as, { body, parentId }, status);
const react = async (as, item, emoji, status = 200) => expectJson(await api(`/api/media/${item.id}/reaction`, { method: 'PUT', secret: as, body: { emoji } }), status);
const bodies = async (as, item) => (await activity(as, item)).comments.map((entry) => entry.body);
const counts = async (as, item) => {
  const entry = (await timeline(as)).items.find((found) => found.id === item.id);
  return [entry.comments, entry.reactions, entry.myReaction];
};
let fromMumComment, fromDadComment, fromFriendComment;

await step('a comment is read only by people who can see its writer', async () => {
  fromMumComment = await comment(mum.secret, forAll, '  Lovely!  ');
  assert.deepEqual([fromMumComment.body, fromMumComment.by.name, fromMumComment.mine, fromMumComment.parentId], ['Lovely!', 'Nana Mum', true, null]);
  fromDadComment = await comment(dad.secret, forAll, 'So proud');
  fromFriendComment = await comment(friend.secret, forAll, 'Gorgeous');
  await comment(owner.secret, forAll, 'Thank you all');
  assert.deepEqual(await bodies(owner.secret, forAll), ['Lovely!', 'So proud', 'Gorgeous', 'Thank you all']);
  assert.deepEqual(await bodies(parent2.secret, forAll), ['Lovely!', 'So proud', 'Gorgeous', 'Thank you all']);
  assert.deepEqual(await bodies(mum.secret, forAll), ['Lovely!', 'Thank you all']);
  assert.deepEqual(await bodies(june.secret, forAll), ['Lovely!', 'Thank you all']);
  assert.deepEqual(await bodies(dad.secret, forAll), ['So proud', 'Thank you all']);
  assert.deepEqual(await bodies(friend.secret, forAll), ['Gorgeous', 'Thank you all']);
});
await step('a reply is read only by people who can see the whole conversation', async () => {
  const reply = await comment(owner.secret, forAll, 'He practised all week', fromDadComment.id);
  assert.equal(reply.parentId, fromDadComment.id);
  // A reply to a reply joins the same conversation.
  const deeper = await comment(dad.secret, forAll, 'It shows', reply.id);
  assert.equal(deeper.parentId, fromDadComment.id);
  assert.deepEqual(await bodies(dad.secret, forAll), ['So proud', 'Thank you all', 'He practised all week', 'It shows']);
  // Mum can see Robin, but not the person Robin was answering.
  assert.deepEqual(await bodies(mum.secret, forAll), ['Lovely!', 'Thank you all']);
  // A comment someone cannot see cannot be answered or deleted by them, and looks like nothing.
  await comment(mum.secret, forAll, 'Hello?', fromDadComment.id, 404);
  await expectJson(await api(`/api/media/${forAll.id}/comments/${fromDadComment.id}`, { method: 'DELETE', secret: mum.secret }), 404);
});
await step('the counts on the timeline add up for each person', async () => {
  assert.deepEqual(await counts(owner.secret, forAll), [6, 0, null]);
  assert.deepEqual(await counts(mum.secret, forAll), [2, 0, null]);
  assert.deepEqual(await counts(dad.secret, forAll), [4, 0, null]);
  assert.deepEqual(await counts(friend.secret, forAll), [2, 0, null]);
  for (const person of [owner, mum, dad, friend]) {
    assert.equal((await counts(person.secret, forAll))[0], (await bodies(person.secret, forAll)).length);
  }
});
await step('commenting needs permission and something to say; a hidden photo has no comments', async () => {
  const quiet = await joinAs({ name: 'Quiet cousin', canComment: false });
  await comment(quiet.secret, forAll, 'Hi', undefined, 403);
  assert.equal((await timeline(quiet.secret)).items.find((entry) => entry.id === forAll.id).canComment, false);
  await comment(mum.secret, forAll, '   ', undefined, 400);
  await comment(owner.secret, forMums, 'Just for you');
  for (const outsider of [parent2, dad, friend]) {
    await activity(outsider.secret, forMums, 404);
    await comment(outsider.secret, forMums, 'Hi', undefined, 404);
    await react(outsider.secret, forMums, '❤️', 404);
  }
  // A comment on one photo cannot be answered from another.
  await comment(owner.secret, forMums, 'Hi', fromMumComment.id, 404);
});
await step('one reaction each, seen by the people who can see who left it', async () => {
  await react(mum.secret, forAll, '❤️');
  await react(dad.secret, forAll, '😂');
  await react(dad.secret, forAll, '👏');
  await react(owner.secret, forAll, '❤️');
  await react(friend.secret, forAll, 'nice', 400);
  const seen = async (as) => (await activity(as, forAll)).reactions.map((entry) => `${entry.by.name} ${entry.emoji}`).sort();
  assert.deepEqual(await seen(owner.secret), ['Grandpa Dad 👏', 'Nana Mum ❤️', 'Robin ❤️']);
  assert.deepEqual(await seen(mum.secret), ['Nana Mum ❤️', 'Robin ❤️']);
  assert.deepEqual(await seen(friend.secret), ['Robin ❤️']);
  assert.deepEqual((await counts(mum.secret, forAll)).slice(1), [2, '❤️']);
  assert.deepEqual((await counts(dad.secret, forAll)).slice(1), [2, '👏']);
  assert.deepEqual((await counts(friend.secret, forAll)).slice(1), [1, null]);
  await expectJson(await api(`/api/media/${forAll.id}/reaction`, { method: 'DELETE', secret: mum.secret }), 200);
  assert.deepEqual((await counts(mum.secret, forAll)).slice(1), [1, null]);
});
await step('people delete their own comments; a parent can delete any, and the replies go too', async () => {
  await expectJson(await api(`/api/media/${forAll.id}/comments/${fromMumComment.id}`, { method: 'DELETE', secret: june.secret }), 403);
  await expectJson(await api(`/api/media/${forAll.id}/comments/${fromMumComment.id}`, { method: 'DELETE', secret: mum.secret }), 200);
  await expectJson(await api(`/api/media/${forAll.id}/comments/${fromDadComment.id}`, { method: 'DELETE', secret: parent2.secret }), 200);
  assert.deepEqual(await bodies(owner.secret, forAll), ['Gorgeous', 'Thank you all']);
  assert.deepEqual(await bodies(dad.secret, forAll), ['Thank you all']);
});
await step('removing someone removes what they wrote', async () => {
  const guest = await joinAs({ name: 'Passing guest' });
  const said = await comment(guest.secret, forAll, 'Hello from the guest');
  await comment(owner.secret, forAll, 'Welcome', said.id);
  await react(guest.secret, forAll, '😍');
  const before = await counts(owner.secret, forAll);
  await expectJson(await api(`/api/albums/${album.id}/members/${guest.memberId}`, { method: 'DELETE', secret: owner.secret }), 200);
  const after = await counts(owner.secret, forAll);
  assert.deepEqual([before[0] - after[0], before[1] - after[1]], [2, 1]);
  assert.ok(!(await bodies(owner.secret, forAll)).some((body) => body === 'Hello from the guest' || body === 'Welcome'));
});

await step('people delete what they added; a parent can delete anything they can see', async () => {
  await expectJson(await api(`/api/media/${forAll.id}`, { method: 'DELETE', secret: friend.secret }), 403);
  await expectJson(await api(`/api/media/${fromMum.id}`, { method: 'DELETE', secret: mum.secret }), 200);
  assert.equal(await sees(owner.secret, fromMum), false);
  await expectJson(await api(`/api/media/${forAll.id}`, { method: 'DELETE', secret: parent2.secret }), 200);
  assert.equal(await sees(dad.secret, forAll), false);
  await get(forAll.file, owner.secret, 404);
});
await step('photos stay when the person who added them is removed, without their name', async () => {
  const kept = await addMedia(friend.secret);
  await expectJson(await api(`/api/albums/${album.id}/members/${friend.memberId}`, { method: 'DELETE', secret: owner.secret }), 200);
  const item = (await timeline(owner.secret)).items.find((entry) => entry.id === kept.id);
  assert.deepEqual([item.addedBy, item.mine], [null, false]);
});
await step('an album\'s photos are invisible from another album', async () => {
  const other = (await get('/api/me', owner.secret)).albums.find((entry) => entry.name === 'Second album');
  assert.deepEqual((await get(`/api/albums/${other.id}/media`, owner.secret)).items, []);
  await get(`/api/albums/${other.id}/media`, mum.secret, 404);
});

// ---------- Passkeys, with a software authenticator standing in for the phone ----------
const rpId = info.linkHost.split(':')[0];
const origin = `https://${rpId}`;
const { publicKey, privateKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
const jwk = publicKey.export({ format: 'jwk' });
const credentialId = randomBytes(16);
const rpIdHash = sha256(rpId);

// The app derives the challenge from the address of the server it is connected to.
const challengeFor = (serverOrigin, nonce) => b64url(sha256(`${serverOrigin}\n${nonce}`));
const clientData = (type, challenge) => Buffer.from(JSON.stringify({ type, challenge, origin, crossOrigin: false }));
const cborBytes = (buf) => Buffer.concat([buf.length < 24 ? Buffer.from([0x40 + buf.length]) : buf.length < 256 ? Buffer.from([0x58, buf.length]) : Buffer.from([0x59, buf.length >> 8, buf.length & 0xff]), buf]);

function registrationResponse(challenge) {
  const coseKey = Buffer.concat([
    Buffer.from([0xa5, 0x01, 0x02, 0x03, 0x26, 0x20, 0x01, 0x21]),
    cborBytes(Buffer.from(jwk.x, 'base64url')),
    Buffer.from([0x22]),
    cborBytes(Buffer.from(jwk.y, 'base64url')),
  ]);
  const authData = Buffer.concat([
    rpIdHash,
    Buffer.from([0x45]), // user present, user verified, credential data attached
    Buffer.from([0, 0, 0, 0]),
    Buffer.alloc(16), // aaguid
    Buffer.from([0, credentialId.length]),
    credentialId,
    coseKey,
  ]);
  const attestationObject = Buffer.concat([
    Buffer.from([0xa3, 0x63]), Buffer.from('fmt'), Buffer.from([0x64]), Buffer.from('none'),
    Buffer.from([0x67]), Buffer.from('attStmt'), Buffer.from([0xa0]),
    Buffer.from([0x68]), Buffer.from('authData'), cborBytes(authData),
  ]);
  return {
    id: b64url(credentialId),
    rawId: b64url(credentialId),
    type: 'public-key',
    clientExtensionResults: {},
    response: { clientDataJSON: b64url(clientData('webauthn.create', challenge)), attestationObject: b64url(attestationObject), transports: ['internal'] },
  };
}

let signCount = 0;
function assertionResponse(challenge) {
  const counter = Buffer.alloc(4);
  counter.writeUInt32BE(++signCount);
  const authData = Buffer.concat([rpIdHash, Buffer.from([0x05]), counter]);
  const clientDataJSON = clientData('webauthn.get', challenge);
  const signature = createSign('SHA256').update(Buffer.concat([authData, sha256(clientDataJSON)])).sign(privateKey);
  return {
    id: b64url(credentialId),
    rawId: b64url(credentialId),
    type: 'public-key',
    clientExtensionResults: {},
    response: { clientDataJSON: b64url(clientDataJSON), authenticatorData: b64url(authData), signature: b64url(signature), userHandle: b64url(owner.accountId) },
  };
}
const loginOptions = () => post('/api/passkeys/login/options', undefined, undefined, 200);

await step('a passkey is registered under the link host, not the server address', async () => {
  const options = await post('/api/passkeys/register/options', owner.secret, undefined, 200);
  assert.equal(options.publicKey.rp.id, rpId);
  assert.equal(options.publicKey.challenge, undefined, 'the server must not hand out a ready-made challenge');
  assert.match(options.publicKey.user.name, /^Robin \(/);
  const response = registrationResponse(challengeFor(SERVER, options.nonce));
  const saved = await post('/api/passkeys/register/verify', owner.secret, { challengeId: options.challengeId, response, name: 'Test phone' });
  assert.equal(saved.credentialId, b64url(credentialId));
  assert.equal((await get('/api/me', owner.secret)).account.hasPasskey, true);
});
await step('sign-in names this server\'s own passkeys, so the phone offers no others', async () => {
  const options = await loginOptions();
  assert.ok(options.publicKey.allowCredentials.some((entry) => entry.id === b64url(credentialId) && entry.type === 'public-key'));
});
await step('the passkey signs in on a new device and yields a fresh device secret', async () => {
  const options = await loginOptions();
  const response = assertionResponse(challengeFor(SERVER, options.nonce));
  const session = await post('/api/passkeys/login/verify', undefined, { challengeId: options.challengeId, response, deviceName: 'New phone' });
  assert.equal(session.accountId, owner.accountId);
  assert.notEqual(session.secret, owner.secret);
  await get('/api/me', session.secret);
});
await step('a signature made for a different server is rejected', async () => {
  // What a dishonest server could obtain: the user signing this server's nonce while connected elsewhere.
  const options = await loginOptions();
  const response = assertionResponse(challengeFor('https://evil.example', options.nonce));
  await post('/api/passkeys/login/verify', undefined, { challengeId: options.challengeId, response }, 401);
});
await step('a challenge cannot be replayed', async () => {
  const options = await loginOptions();
  const response = assertionResponse(challengeFor(SERVER, options.nonce));
  await post('/api/passkeys/login/verify', undefined, { challengeId: options.challengeId, response });
  await post('/api/passkeys/login/verify', undefined, { challengeId: options.challengeId, response }, 400);
});
await step('an unknown passkey is told it belongs elsewhere', async () => {
  const options = await loginOptions();
  const response = { ...assertionResponse(challengeFor(SERVER, options.nonce)), id: b64url(randomBytes(16)) };
  await post('/api/passkeys/login/verify', undefined, { challengeId: options.challengeId, response }, 404);
});
await step('a person lists their own passkeys and can remove one, which stops it signing in', async () => {
  const mine = (await get('/api/passkeys', owner.secret)).passkeys;
  assert.equal(mine.length, 1);
  assert.equal(mine[0].id, b64url(credentialId));
  assert.equal(mine[0].name, 'Test phone');
  assert.ok(mine[0].lastUsedAt >= mine[0].createdAt);
  assert.deepEqual((await get('/api/passkeys', june.secret)).passkeys, []);
  await expectJson(await api(`/api/passkeys/${mine[0].id}`, { method: 'DELETE', secret: june.secret }), 404);
  await expectJson(await api(`/api/passkeys/${mine[0].id}`, { method: 'DELETE', secret: owner.secret }), 200);
  assert.equal((await get('/api/me', owner.secret)).account.hasPasskey, false);
  await post('/api/passkeys/login/options', undefined, undefined, 404);
});

await step('the years with something in them are listed, and only for what that person can see', async () => {
  const old = await addMedia(owner.secret, { audience: 'admins', takenAt: Date.UTC(2019, 5, 1) });
  assert.ok((await get(`/api/albums/${album.id}/media/years`, owner.secret)).years.includes(2019));
  assert.ok(!(await get(`/api/albums/${album.id}/media/years`, june.secret)).years.includes(2019));
  const page = await get(`/api/albums/${album.id}/media?before=${Date.UTC(2020, 0, 1)}_0`, owner.secret);
  assert.equal(page.items[0].id, old.id);
});

// ---------- Notifications ----------
// When the server under test was started with PUSH_URL pointing here, what it sends is checked too.
const capturePort = Number(process.env.PUSH_CAPTURE_PORT) || 0;
const sent = [];
const capture = capturePort
  ? createServer((req, res) => {
      let raw = '';
      req.on('data', (chunk) => (raw += chunk));
      req.on('end', () => {
        const messages = JSON.parse(raw);
        sent.push(...messages);
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify({ data: messages.map(() => ({ status: 'ok' })) }));
      });
    }).listen(capturePort)
  : null;
const put = async (path, secret, body, status = 200) => expectJson(await api(path, { method: 'PUT', secret, body }), status);

await step('a device registers where to be notified, and nonsense is refused', async () => {
  await put('/api/push-token', owner.secret, { token: 'ExponentPushToken[owner-phone]' });
  await put('/api/push-token', june.secret, { token: 'ExponentPushToken[june-phone]' });
  await put('/api/push-token', june.secret, { token: 'https://example.com/' }, 400);
  await put('/api/push-token', undefined, { token: 'ExponentPushToken[x]' }, 401);
});
await step('a relative adding something tells the parents once, and passing it on tells the family without a name', async () => {
  const first = await addMedia(mum.secret, {});
  await addMedia(mum.secret, {});
  await expectJson(await api(`/api/media/${first.id}`, { method: 'PATCH', secret: owner.secret, body: { audience: 'everyone' } }), 200);
  if (capture) {
    const toOwner = sent.filter((message) => message.to === 'ExponentPushToken[owner-phone]');
    assert.equal(toOwner.length, 1, 'two uploads in a row make one notification');
    assert.match(toOwner[0].body, /added something/);
    assert.equal(toOwner[0].data.url, `/album/${album.id}/waiting`);
    const toJune = sent.filter((message) => message.to === 'ExponentPushToken[june-phone]');
    assert.equal(toJune.length, 1);
    assert.doesNotMatch(toJune[0].body, /Josh|June|Pete/);
  }
});
await step('someone can switch off notifications of new photos for themselves, and back on', async () => {
  const mine = async (secret, notifyNew, status = 200) => expectJson(await api(`/api/albums/${album.id}/me`, { method: 'PATCH', secret, body: { notifyNew } }), status);
  assert.equal((await get(`/api/albums/${album.id}`, june.secret)).me.notifyNew, true);
  await mine(june.secret, 'no', 400);
  await mine(undefined, false, 401);
  assert.equal((await mine(owner.secret, false)).me.notifyNew, false);
  assert.equal((await get(`/api/albums/${album.id}`, owner.secret)).me.notifyNew, false);
  assert.equal((await get(`/api/albums/${album.id}`, june.secret)).me.notifyNew, true, 'the choice is each person’s own');
  const news = () => sent.filter((message) => message.to === 'ExponentPushToken[owner-phone]' && message.data.url === `/album/${album.id}`).length;
  const before = news();
  await addMedia(parent2.secret, { audience: 'everyone' });
  if (capture) assert.equal(news(), before, 'switched off, a new photo says nothing');
  await mine(owner.secret, true);
  await addMedia(parent2.secret, { audience: 'everyone' });
  if (capture) assert.equal(news(), before + 1, 'switched back on, it does');
});

// ---------- Recent and seen-by ----------
await step('Recent lists new photos, comments on what you added and hearts on it, and opening it is remembered', async () => {
  const fresh = await addMedia(owner.secret, { audience: 'everyone' });
  await post(`/api/media/${fresh.id}/comments`, june.secret, { body: 'Lovely!' });
  await expectJson(await api(`/api/media/${fresh.id}/reaction`, { method: 'PUT', secret: june.secret, body: { emoji: '❤️' } }), 200);
  const mine = await get(`/api/albums/${album.id}/recent`, owner.secret);
  const comment = mine.entries.find((entry) => entry.type === 'comment' && entry.media?.id === fresh.id);
  assert.equal(comment.body, 'Lovely!');
  assert.ok(mine.entries.some((entry) => entry.type === 'reaction' && entry.media?.id === fresh.id && entry.others === 0));
  assert.ok(!mine.entries.some((entry) => entry.type === 'added' && entry.ids.includes(fresh.id)), 'your own photos are not news to you');
  const hers = await get(`/api/albums/${album.id}/recent`, june.secret);
  assert.ok(hers.entries.some((entry) => entry.type === 'added' && entry.ids.includes(fresh.id)));
  assert.ok(!hers.entries.some((entry) => entry.type === 'joined'), 'only parents are told who joined');
  assert.equal(hers.seenAt, 0);
  await post(`/api/albums/${album.id}/recent/seen`, june.secret, undefined, 200);
  assert.ok((await get(`/api/albums/${album.id}/recent`, june.secret)).seenAt > 0);
  if (capture) assert.ok(sent.some((message) => message.to === 'ExponentPushToken[owner-phone]' && /commented on your photo/.test(message.body)));
});
await step('seen-by is recorded on opening, shown to parents and the uploader only, and switching it off forgets it', async () => {
  const photo = await addMedia(owner.secret, { audience: 'everyone' });
  await post(`/api/media/${photo.id}/seen`, june.secret, undefined, 200);
  await post(`/api/media/${photo.id}/seen`, june.secret, undefined, 200);
  await post(`/api/media/${photo.id}/seen`, owner.secret, undefined, 200);
  const seen = await get(`/api/media/${photo.id}/seen`, owner.secret);
  assert.deepEqual(seen.people.map((person) => person.id), [june.memberId]);
  assert.equal((await get(`/api/media/${photo.id}`, owner.secret)).seenBy, 1);
  assert.equal((await get(`/api/media/${photo.id}`, june.secret)).seenBy, undefined);
  await get(`/api/media/${photo.id}/seen`, june.secret, 403);
  await expectJson(await api(`/api/albums/${album.id}`, { method: 'PATCH', secret: june.secret, body: { seenBy: false } }), 403);
  assert.equal((await expectJson(await api(`/api/albums/${album.id}`, { method: 'PATCH', secret: owner.secret, body: { seenBy: false } }), 200)).seenBy, false);
  await post(`/api/media/${photo.id}/seen`, june.secret, undefined, 200);
  assert.deepEqual((await get(`/api/media/${photo.id}/seen`, owner.secret)).people, []);
  assert.equal((await get(`/api/media/${photo.id}`, owner.secret)).seenBy, undefined);
  await expectJson(await api(`/api/albums/${album.id}`, { method: 'PATCH', secret: owner.secret, body: { seenBy: true } }), 200);
  assert.deepEqual((await get(`/api/media/${photo.id}/seen`, owner.secret)).people, []);
});
// ---------- Reports, hiding, the storage figure, review links, deleting an account ----------
const del = async (path, secret, status = 200) => expectJson(await api(path, { method: 'DELETE', secret }), status);
const admin = (path, options = {}) => api(path, { ...options, headers: { 'x-admin-token': ADMIN_TOKEN } });
await step('a parent is told how much the album holds; the owner\'s own album has no limit', async () => {
  const detail = await get(`/api/albums/${album.id}`, owner.secret);
  assert.ok(detail.storage.used > 0);
  assert.equal(detail.storage.limit, null);
  assert.equal(detail.usage.photos.limit, null);
  assert.equal(detail.usage.videoMs.limit, null);
  assert.deepEqual(detail.adding, { photos: true, videos: true });
  assert.equal((await get(`/api/albums/${album.id}`, june.secret)).storage, undefined);
});
const ann = await joinAs({ name: 'Cousin Ann' });
const bob = await joinAs({ name: 'Uncle Bob' });
await step('a reported photo goes to whoever runs the server, and vanishes for the reporter alone', async () => {
  const photo = await addMedia(owner.secret, { audience: 'everyone' });
  await post(`/api/media/${photo.id}/report`, owner.secret, { reason: 'other' }, 400);
  await post(`/api/media/${photo.id}/report`, ann.secret, { reason: 'nonsense' }, 400);
  await post(`/api/media/${photo.id}/report`, ann.secret, { reason: 'illegal', note: 'Please look' });
  assert.equal(await sees(ann.secret, photo), false);
  await get(`/api/media/${photo.id}`, ann.secret, 404);
  assert.equal(await sees(bob.secret, photo), true);
  assert.equal((await get(`/api/albums/${album.id}`, owner.secret)).reports, 0, 'parents are not sent photo reports');

  await expectJson(await api('/api/admin/reports'), 403);
  const { reports } = await expectJson(await admin('/api/admin/reports'), 200);
  const report = reports.find((entry) => entry.note === 'Please look');
  assert.deepEqual([report.kind, report.reason, report.albumName, report.mediaKind], ['media', 'illegal', 'Carter family', 'photo']);
  assert.equal(JSON.stringify(report).includes(ann.memberId), false, 'the report does not say who sent it');
  const file = await admin(report.file);
  assert.deepEqual(Buffer.from(await file.arrayBuffer()), photo.bytes);
  await expectJson(await admin(`/api/admin/reports/${report.id}`, { method: 'POST', body: { action: 'remove' } }), 200);
  assert.equal(await sees(bob.secret, photo), false);
  assert.ok(!(await expectJson(await admin('/api/admin/reports'), 200)).reports.some((entry) => entry.id === report.id));
});
await step('a reported comment goes to the parents, unnamed, and one of them settles it', async () => {
  const photo = await addMedia(owner.secret, { audience: 'everyone' });
  const comment = await post(`/api/media/${photo.id}/comments`, bob.secret, { body: 'Something unkind' });
  await post(`/api/media/${photo.id}/comments/${comment.id}/report`, bob.secret, { reason: 'abusive' }, 400);
  await post(`/api/media/${photo.id}/comments/${comment.id}/report`, ann.secret, { reason: 'abusive' });
  assert.deepEqual((await get(`/api/media/${photo.id}/activity`, ann.secret)).comments, []);
  assert.equal((await get(`/api/media/${photo.id}/activity`, bob.secret)).comments.length, 1);
  assert.equal((await get(`/api/albums/${album.id}`, owner.secret)).reports, 1);
  await get(`/api/albums/${album.id}/reports`, ann.secret, 403);
  const { reports } = await get(`/api/albums/${album.id}/reports`, owner.secret);
  assert.deepEqual([reports[0].reason, reports[0].comment.body, reports[0].comment.by], ['abusive', 'Something unkind', 'Uncle Bob']);
  assert.equal(JSON.stringify(reports).includes('Cousin Ann'), false);
  assert.ok(!(await expectJson(await admin('/api/admin/reports'), 200)).reports.some((entry) => entry.comment === 'Something unkind'), 'an unkind comment is the family\'s business');
  await post(`/api/albums/${album.id}/reports/${reports[0].id}`, owner.secret, { action: 'remove' }, 200);
  assert.deepEqual((await get(`/api/media/${photo.id}/activity`, bob.secret)).comments, []);
  assert.equal((await get(`/api/albums/${album.id}`, owner.secret)).reports, 0);

  // A comment said to be illegal, or one a parent wrote, reaches the server as well.
  const second = await post(`/api/media/${photo.id}/comments`, owner.secret, { body: 'From a parent' });
  await post(`/api/media/${photo.id}/comments/${second.id}/report`, ann.secret, { reason: 'unwanted' });
  assert.ok((await expectJson(await admin('/api/admin/reports'), 200)).reports.some((entry) => entry.comment === 'From a parent'));
  const again = (await get(`/api/albums/${album.id}/reports`, owner.secret)).reports[0];
  await post(`/api/albums/${album.id}/reports/${again.id}`, owner.secret, { action: 'keep' }, 200);
  assert.equal((await get(`/api/media/${photo.id}/activity`, bob.secret)).comments.length, 1);
});
await step('hiding someone removes their photos, comments and name for you alone, and can be undone', async () => {
  const uploader = await joinAs({ name: 'Aunt Flo', canUpload: true });
  const hers = await addMedia(uploader.secret);
  await expectJson(await api(`/api/media/${hers.id}`, { method: 'PATCH', secret: owner.secret, body: { audience: 'everyone' } }), 200);
  const photo = await addMedia(owner.secret, { audience: 'everyone' });
  await post(`/api/media/${photo.id}/comments`, uploader.secret, { body: 'Hello from Flo' });
  await post(`/api/albums/${album.id}/hidden`, ann.secret, { memberId: ann.memberId }, 400);
  await post(`/api/albums/${album.id}/hidden`, ann.secret, { memberId: 'nobody' }, 404);
  await post(`/api/albums/${album.id}/hidden`, ann.secret, { memberId: uploader.memberId });
  assert.equal(await sees(ann.secret, hers), false);
  assert.deepEqual((await get(`/api/media/${photo.id}/activity`, ann.secret)).comments, []);
  assert.ok(!(await get(`/api/albums/${album.id}/members`, ann.secret)).members.some((member) => member.id === uploader.memberId));
  assert.deepEqual((await get(`/api/albums/${album.id}/hidden`, ann.secret)).people.map((person) => person.name), ['Aunt Flo']);
  assert.equal(await sees(bob.secret, hers), true);
  assert.equal((await get(`/api/media/${photo.id}/activity`, bob.secret)).comments.length, 1);
  await del(`/api/albums/${album.id}/hidden/${uploader.memberId}`, ann.secret);
  assert.equal(await sees(ann.secret, hers), true);
});
await step('a review link lets in any number of guests until it is revoked', async () => {
  await post(`/api/albums/${album.id}/review-link`, parent2.secret, undefined, 403);
  assert.equal((await get(`/api/albums/${album.id}/review-link`, owner.secret)).exists, false);
  const first = await post(`/api/albums/${album.id}/review-link`, owner.secret);
  const { link } = await post(`/api/albums/${album.id}/review-link`, owner.secret);
  await get(`/api/invites/${tokenOf(first.link)}`, undefined, 404);
  const preview = await get(`/api/invites/${tokenOf(link)}`);
  assert.deepEqual([preview.kind, preview.albumName, preview.returning], ['member', 'Carter family', false]);
  const one = await post('/api/join', undefined, { token: tokenOf(link), name: 'Reviewer' });
  const two = await post('/api/join', undefined, { token: tokenOf(link) });
  assert.notEqual(one.accountId, two.accountId);
  const detail = await get(`/api/albums/${album.id}`, one.secret);
  assert.deepEqual([detail.me.name, detail.me.role, detail.me.guest], ['Reviewer', 'member', true]);
  assert.equal((await get(`/api/albums/${album.id}`, june.secret)).me.guest, false);
  assert.equal((await get(`/api/albums/${album.id}/review-link`, owner.secret)).guests, 2);
  await del(`/api/albums/${album.id}/review-link`, owner.secret);
  await post('/api/join', undefined, { token: tokenOf(link) }, 404);
  await get('/api/me', one.secret, 401);
});
await step('deleting an account: a relative leaves and their photos stay; whoever runs the server cannot', async () => {
  const leaver = await joinAs({ name: 'Leaving Lou', canUpload: true });
  const hers = await addMedia(leaver.secret);
  await expectJson(await api(`/api/media/${hers.id}`, { method: 'PATCH', secret: owner.secret, body: { audience: 'everyone' } }), 200);
  const photo = await addMedia(owner.secret, { audience: 'everyone' });
  await post(`/api/media/${photo.id}/comments`, leaver.secret, { body: 'Bye' });
  const preview = await get('/api/account', leaver.secret);
  assert.equal(preview.canDelete, true);
  assert.deepEqual([preview.albums[0].name, preview.albums[0].deletesAlbum], ['Carter family', false]);
  assert.deepEqual(await del('/api/account', leaver.secret), { deleted: true, albums: [] });
  await get('/api/me', leaver.secret, 401);
  const kept = await get(`/api/media/${hers.id}`, owner.secret);
  assert.equal(kept.addedBy, null);
  assert.deepEqual((await get(`/api/media/${photo.id}/activity`, owner.secret)).comments, []);
  assert.ok(!(await get(`/api/albums/${album.id}/members`, owner.secret)).members.some((member) => member.id === leaver.memberId));

  assert.equal((await get('/api/account', owner.secret)).canDelete, false);
  await del('/api/account', owner.secret, 403);
  assert.match(await (await api('/delete-account')).text(), /Delete your Reelatives account/);
});
capture?.close();

console.log(`\n${passed} checks passed.`);
