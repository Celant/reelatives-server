import { decodeAttestationObject } from '@simplewebauthn/server/helpers';
import { X509Certificate } from '@peculiar/x509';

import type { DeviceCheck, Platform } from './platform';
import { googleAccess } from './stores';
import { base64url, HttpError, now, sha256 } from './util';

/*
 * The device check. On a server anyone can sign up on, an account can be asked to come from the
 * published app on a real phone, not from a script. The phone gets a statement from Apple (App
 * Attest) or Google (Play Integrity) about a one-time value this server chose, and sends it with
 * the sign-up. It is asked for once, when the account is made, and nothing about the phone is kept.
 */

export type DeviceProof = { platform: 'ios'; keyId: string; attestation: string } | { platform: 'android'; token: string } | { platform: 'test'; token: string };

/** Shown when the check fails. It never says which part failed: that would only help someone getting round it. */
const refused = () => new HttpError(403, 'This phone could not be checked, so an album can’t be started from it. Update Reelatives from the app store and try again.');
const unavailable = () => new HttpError(503, 'The phone could not be checked just now. Try again in a moment.');

/** What the phone is asked to have vouched for. The same text is built in the app. */
export const deviceChallenge = (nonce: string) => `signup\n${nonce}`;

const bytes = (base64: string) => Uint8Array.from(atob(base64.replace(/-/g, '+').replace(/_/g, '/')), (char) => char.charCodeAt(0));
const same = (a: Uint8Array, b: Uint8Array) => a.length === b.length && a.every((byte, index) => byte === b[index]);
const digest = async (data: Uint8Array) => new Uint8Array(await crypto.subtle.digest('SHA-256', data as Uint8Array<ArrayBuffer>));

// ---- Apple ----

/** Apple App Attestation Root CA, from https://www.apple.com/certificateauthority/. Valid until 2045. */
const APPLE_ROOT = `MIICITCCAaegAwIBAgIQC/O+DvHN0uD7jG5yH2IXmDAKBggqhkjOPQQDAzBSMSYw
JAYDVQQDDB1BcHBsZSBBcHAgQXR0ZXN0YXRpb24gUm9vdCBDQTETMBEGA1UECgwK
QXBwbGUgSW5jLjETMBEGA1UECAwKQ2FsaWZvcm5pYTAeFw0yMDAzMTgxODMyNTNa
Fw00NTAzMTUwMDAwMDBaMFIxJjAkBgNVBAMMHUFwcGxlIEFwcCBBdHRlc3RhdGlv
biBSb290IENBMRMwEQYDVQQKDApBcHBsZSBJbmMuMRMwEQYDVQQIDApDYWxpZm9y
bmlhMHYwEAYHKoZIzj0CAQYFK4EEACIDYgAERTHhmLW07ATaFQIEVwTtT4dyctdh
NbJhFs/Ii2FdCgAHGbpphY3+d8qjuDngIN3WVhQUBHAoMeQ/cLiP1sOUtgjqK9au
Yen1mMEvRq9Sk3Jm5X8U62H+xTD3FE9TgS41o0IwQDAPBgNVHRMBAf8EBTADAQH/
MB0GA1UdDgQWBBSskRBTM72+aEH/pwyp5frq5eWKoTAOBgNVHQ8BAf8EBAMCAQYw
CgYIKoZIzj0EAwMDaAAwZQIwQgFGnByvsiVbpTKwSga0kP0e8EeDS4+sQmTvb7vn
53O5+FRXgeLhpJ06ysC5PrOyAjEAp5U4xDgEgllF7En3VcE3iexZZtKeYnpqtijV
oyFraWVIyd/dganmrduC1bmTBGwD`.replace(/\s+/g, '');

const NONCE_EXTENSION = '1.2.840.113635.100.8.2';
/** A DER sequence holding one tagged 32-byte octet string: 30 24 a1 22 04 20, then the nonce. */
const NONCE_PREFIX = Uint8Array.from([0x30, 0x24, 0xa1, 0x22, 0x04, 0x20]);
/** "appattest" and seven zero bytes: a key made by a build from the App Store or TestFlight. A development build says "appattestdevelop". */
const PRODUCTION = Uint8Array.from([...new TextEncoder().encode('appattest'), 0, 0, 0, 0, 0, 0, 0]);

/**
 * Checks what an iPhone sent, by the steps in Apple's "Validating apps that connect to your server".
 * Returns false for anything that does not hold; throws only if the input cannot be read at all.
 */
export async function verifyAppAttest(input: {
  attestation: string;
  keyId: string;
  /** The bytes the app handed to Apple as the "client data hash". The published app hands over the SHA-256 of the challenge text. */
  clientData: Uint8Array;
  appId: string;
  at: number;
}): Promise<boolean> {
  const keyId = bytes(input.keyId);
  const decoded = decodeAttestationObject(bytes(input.attestation));
  if ((decoded.get('fmt') as string) !== 'apple-appattest') return false;
  const authData = decoded.get('authData');
  const chain = ((decoded.get('attStmt').get('x5c') as Uint8Array[] | undefined) ?? []).map((der) => new X509Certificate(der as Uint8Array<ArrayBuffer>));
  if (chain.length !== 2) return false;
  const [leaf, intermediate] = chain;

  // 1. The certificates lead back to Apple, and were in date when the phone was checked.
  const root = new X509Certificate(bytes(APPLE_ROOT));
  const date = new Date(input.at);
  if (!(await intermediate.verify({ publicKey: root.publicKey, date })) || !(await leaf.verify({ publicKey: intermediate.publicKey, date }))) return false;

  // 2 to 4. The certificate was made for this server's one-time value and nothing else.
  const nonce = await digest(Uint8Array.from([...authData, ...input.clientData]));
  const extension = leaf.getExtension(NONCE_EXTENSION);
  if (!extension) return false;
  const value = new Uint8Array(extension.value);
  if (value.length !== NONCE_PREFIX.length + 32 || !same(value.subarray(0, NONCE_PREFIX.length), NONCE_PREFIX) || !same(value.subarray(NONCE_PREFIX.length), nonce)) return false;

  // 5. The key the phone named is the one the certificate is for. The key is the last 65 bytes of its public key record.
  const publicKey = new Uint8Array(leaf.publicKey.rawData).slice(-65);
  if (publicKey[0] !== 0x04 || !same(await digest(publicKey), keyId)) return false;

  // 6 to 9. It is this app, a build from the store, a key that has never been used, and the same key again.
  // The record is read by position: app hash (32 bytes), flags (1), counter (4), kind of build (16), key length (2), key.
  // Apple adds details after the key that a general passkey parser trips over.
  if (authData.length < 55) return false;
  if (!same(authData.subarray(0, 32), await digest(new TextEncoder().encode(input.appId)))) return false;
  if (authData.subarray(33, 37).some((byte) => byte !== 0)) return false;
  if (!same(authData.subarray(37, 53), PRODUCTION)) return false;
  const keyLength = (authData[53] << 8) | authData[54];
  return same(authData.subarray(55, 55 + keyLength), keyId);
}

// ---- Google ----

interface Verdict {
  requestDetails?: { requestPackageName?: string; requestHash?: string; timestampMillis?: string };
  appIntegrity?: { appRecognitionVerdict?: string };
  deviceIntegrity?: { deviceRecognitionVerdict?: string[] };
}

const VERDICT_LIFETIME_MS = 10 * 60 * 1000;

/** What Google's answer has to say: this app as Play published it, on a real Android phone, about this request, just now. */
export function acceptVerdict(verdict: Verdict, expected: { packageName: string; requestHash: string; at: number }): boolean {
  const made = Number(verdict.requestDetails?.timestampMillis);
  return (
    verdict.requestDetails?.requestPackageName === expected.packageName &&
    verdict.requestDetails.requestHash === expected.requestHash &&
    Number.isFinite(made) &&
    Math.abs(expected.at - made) < VERDICT_LIFETIME_MS &&
    verdict.appIntegrity?.appRecognitionVerdict === 'PLAY_RECOGNIZED' &&
    (verdict.deviceIntegrity?.deviceRecognitionVerdict ?? []).includes('MEETS_DEVICE_INTEGRITY')
  );
}

/** The token is unreadable to anyone but Google, so Google is asked what it says. */
async function verifyPlayIntegrity(p: Platform, keys: NonNullable<DeviceCheck['google']>, token: string, requestHash: string): Promise<boolean> {
  if (!/^[A-Za-z0-9._-]{20,20000}$/.test(token)) return false;
  let response: Response;
  try {
    response = await fetch(`https://playintegrity.googleapis.com/v1/${encodeURIComponent(p.config.androidPackage)}:decodeIntegrityToken`, {
      method: 'POST',
      headers: { authorization: `Bearer ${await googleAccess(keys, 'https://www.googleapis.com/auth/playintegrity')}`, 'content-type': 'application/json' },
      body: JSON.stringify({ integrity_token: token }),
      signal: AbortSignal.timeout(8000),
    });
  } catch {
    throw unavailable();
  }
  if (response.status === 400) return false;
  if (!response.ok) {
    console.error(`Google would not read a Play Integrity token (${response.status}). The service account needs the Play Integrity API, in the Cloud project linked to the app in Play Console.`);
    throw unavailable();
  }
  const body = (await response.json().catch(() => null)) as { tokenPayloadExternal?: Verdict } | null;
  return !!body?.tokenPayloadExternal && acceptVerdict(body.tokenPayloadExternal, { packageName: p.config.androidPackage, requestHash, at: now() });
}

// ---- Both ----

/** The value an Android phone asks Google to vouch for, and the pretend proof a test sends. */
export const requestHash = async (nonce: string) => base64url(await sha256(deviceChallenge(nonce)));

/**
 * Decides whether a sign-up may go ahead. `nonce` is null when the phone sent no proof, or one for
 * a challenge that was never issued. Throws with a message for the person if not.
 */
export async function checkDevice(p: Platform, proof: unknown, nonce: string | null): Promise<void> {
  const check = p.config.deviceCheck;
  if (!check) return;
  const sent = proof && typeof proof === 'object' ? (proof as Record<string, unknown>) : null;
  if (!sent || nonce === null) {
    // An older build of the app, or a phone that cannot be checked. Let through until the check is required.
    if (check.mode === 'optional') return;
    throw refused();
  }
  let ok = false;
  let failure: unknown = null;
  try {
    if (sent.platform === 'ios' && typeof sent.keyId === 'string' && typeof sent.attestation === 'string') {
      ok = await verifyAppAttest({ attestation: sent.attestation, keyId: sent.keyId, clientData: new Uint8Array(await sha256(deviceChallenge(nonce))), appId: p.config.appleAppId, at: now() });
    } else if (sent.platform === 'android' && typeof sent.token === 'string' && check.google) {
      ok = await verifyPlayIntegrity(p, check.google, sent.token, await requestHash(nonce));
    } else if (sent.platform === 'test' && check.mode === 'test') {
      ok = sent.token === (await requestHash(nonce));
    }
  } catch (error) {
    failure = error;
  }
  // Every result is logged, so the logs show whether real phones pass before the check is made required.
  console.log(`device check: ${String(sent.platform)} ${ok ? 'passed' : 'failed'}${failure ? ` (${failure instanceof Error ? failure.message : String(failure)})` : ''}`);
  if (ok) return;
  // While the check is optional nobody is turned away by it: a fault in the check must not stop sign-ups.
  if (check.mode === 'optional') return;
  if (failure instanceof HttpError) throw failure;
  throw refused();
}
