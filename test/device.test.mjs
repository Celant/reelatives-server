// Checks of the device check that need no running server: Apple's own worked example, and what is
// accepted from Google. Usage: node test/device.test.mjs
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

const out = join(mkdtempSync(join(tmpdir(), 'reelatives-device-')), 'device.mjs');
await build({ entryPoints: ['src/device.ts'], bundle: true, platform: 'node', format: 'esm', target: 'node22', outfile: out, logLevel: 'error' });
const { verifyAppAttest, acceptVerdict } = await import(pathToFileURL(out).href);

const sample = JSON.parse(readFileSync(new URL('./fixtures/app-attest-sample.json', import.meta.url), 'utf8'));
const at = Date.parse(sample.validAt);
// Apple's example hands over the challenge as it is, where the published app hands over its hash.
const good = { attestation: sample.attestation, keyId: sample.keyId, clientData: new TextEncoder().encode(sample.challenge), appId: sample.appId, at };

let passed = 0;
async function step(name, run) {
  await run();
  passed += 1;
  console.log(`  ok  ${name}`);
}

await step('Apple’s worked example is accepted', async () => {
  assert.equal(await verifyAppAttest(good), true);
});
await step('and refused for another challenge, app, key or day', async () => {
  assert.equal(await verifyAppAttest({ ...good, clientData: new TextEncoder().encode('another_challenge') }), false);
  assert.equal(await verifyAppAttest({ ...good, appId: '1234567890.com.example.other' }), false);
  assert.equal(await verifyAppAttest({ ...good, keyId: Buffer.alloc(32, 7).toString('base64') }), false);
  // The certificate Apple issues for a key lasts three days.
  assert.equal(await verifyAppAttest({ ...good, at: at + 30 * 24 * 60 * 60 * 1000 }), false);
});
await step('a changed attestation is refused', async () => {
  const bytes = Buffer.from(sample.attestation, 'base64');
  bytes[bytes.length - 40] ^= 1;
  assert.equal(await verifyAppAttest({ ...good, attestation: bytes.toString('base64') }).catch(() => false), false);
});
await step('Google’s answer has to be this app, a real phone, this request, and recent', async () => {
  const expected = { packageName: 'io.example.app', requestHash: 'abc', at: 1_000_000_000_000 };
  const verdict = {
    requestDetails: { requestPackageName: 'io.example.app', requestHash: 'abc', timestampMillis: String(expected.at - 5000) },
    appIntegrity: { appRecognitionVerdict: 'PLAY_RECOGNIZED' },
    deviceIntegrity: { deviceRecognitionVerdict: ['MEETS_DEVICE_INTEGRITY'] },
  };
  assert.equal(acceptVerdict(verdict, expected), true);
  assert.equal(acceptVerdict({ ...verdict, appIntegrity: { appRecognitionVerdict: 'UNRECOGNIZED_VERSION' } }, expected), false);
  assert.equal(acceptVerdict({ ...verdict, deviceIntegrity: { deviceRecognitionVerdict: [] } }, expected), false);
  assert.equal(acceptVerdict({ ...verdict, deviceIntegrity: {} }, expected), false);
  assert.equal(acceptVerdict({ ...verdict, requestDetails: { ...verdict.requestDetails, requestHash: 'other' } }, expected), false);
  assert.equal(acceptVerdict({ ...verdict, requestDetails: { ...verdict.requestDetails, requestPackageName: 'io.example.fake' } }, expected), false);
  assert.equal(acceptVerdict({ ...verdict, requestDetails: { ...verdict.requestDetails, timestampMillis: String(expected.at - 3_600_000) } }, expected), false);
  assert.equal(acceptVerdict({}, expected), false);
});

console.log(`\n${passed} checks passed.`);
