import { verifyAuthenticationResponse, verifyRegistrationResponse } from '@simplewebauthn/server';
import type { AuthenticationResponseJSON, RegistrationResponseJSON } from '@simplewebauthn/server';
import type { Hono } from 'hono';

import { createSession } from './auth';
import type { Platform } from './platform';
import { type AppEnv, base64url, cleanText, type Ctx, fromBase64url, HttpError, newId, now, randomToken, readJson, serverOrigin, sha256 } from './util';

/*
 * Passkeys when the server's own domain cannot be the passkey domain.
 *
 * A phone only lets an app use passkeys for domains listed inside the app at build time, so a
 * self-hosted server's domain can never qualify. Every server therefore uses the app's one link
 * host as the passkey domain ("RP ID"), and stores its own public key per account.
 *
 * Sharing one passkey domain removes the usual guarantee that a passkey signature is tied to the
 * site that asked for it: a dishonest server could ask a second server for a challenge and get
 * the user to sign it. To restore that guarantee the server never hands out a challenge directly.
 * It hands out a nonce, and both sides derive the challenge from the server's own address:
 *
 *     challenge = SHA-256(serverOrigin + "\n" + nonce)
 *
 * The app uses the address it is actually talking to, so a signature made for one server is
 * useless at any other.
 */

const CHALLENGE_LIFETIME_MS = 5 * 60 * 1000;
/** Passkeys are for the people who run albums getting back in, so a server holds a handful. */
const MAX_LISTED_PASSKEYS = 64;
/** One person keeps a few: a phone, a tablet, a security key. */
const MAX_PASSKEYS_EACH = 10;

function passkeyDomain(p: Platform): { rpId: string; origins: string[] } {
  const rpId = p.config.linkHost.split(':')[0];
  // iOS reports the passkey domain as the origin; Android reports the app's signing key hash.
  return { rpId, origins: [`https://${rpId}`, ...p.config.passkeyExtraOrigins] };
}

async function boundChallenge(p: Platform, c: Ctx, nonce: string): Promise<string> {
  return base64url(await sha256(`${serverOrigin(p, c)}\n${nonce}`));
}

export async function issueChallenge(p: Platform, accountId: string | null): Promise<{ challengeId: string; nonce: string }> {
  const challengeId = newId();
  const nonce = randomToken(32);
  await p.db.run('INSERT INTO challenges (id, nonce, account_id, expires_at) VALUES (?, ?, ?, ?)', challengeId, nonce, accountId, now() + CHALLENGE_LIFETIME_MS);
  return { challengeId, nonce };
}

/** A challenge can be spent once, whether or not verification then succeeds. */
export async function spendChallenge(p: Platform, challengeId: unknown): Promise<{ nonce: string; account_id: string | null }> {
  if (typeof challengeId !== 'string') throw new HttpError(400, 'challengeId is required.');
  const row = await p.db.first<{ nonce: string; account_id: string | null }>(
    'DELETE FROM challenges WHERE id = ? AND expires_at >= ? RETURNING nonce, account_id',
    challengeId,
    now(),
  );
  if (!row) throw new HttpError(400, 'This sign-in attempt has expired. Try again.');
  return row;
}

/** Routes that need no sign-in. Registered before the sign-in check. */
export function passkeyLoginRoutes(app: Hono<AppEnv>, p: Platform) {
  app.post('/api/passkeys/login/options', async (c) => {
    // Every server shares one passkey domain, so without this list the phone offers passkeys from
    // other servers too, and pre-selects whichever was used last. Naming this server's own passkeys
    // narrows the choice to ones that can work here. The cost: anyone who knows the address can
    // count them. The IDs are random and useless without the phone that holds the private key.
    const own = await p.db.all<{ credential_id: string }>('SELECT credential_id FROM passkeys ORDER BY created_at DESC LIMIT ?', MAX_LISTED_PASSKEYS);
    if (own.length === 0) throw new HttpError(404, 'Nobody has set up a passkey on this server yet.');
    const challenge = await issueChallenge(p, null);
    const allowCredentials = own.map((row) => ({ id: row.credential_id, type: 'public-key' as const }));
    return c.json({ ...challenge, publicKey: { rpId: passkeyDomain(p).rpId, allowCredentials, userVerification: 'required', timeout: 60_000 } });
  });

  app.post('/api/passkeys/login/verify', async (c) => {
    const body = await readJson<{ challengeId?: unknown; response?: AuthenticationResponseJSON; deviceName?: unknown }>(c);
    if (!body.response) throw new HttpError(400, 'response is required.');
    const challenge = await spendChallenge(p, body.challengeId);

    const passkey = await p.db.first<{ credential_id: string; public_key: string; counter: number; account_id: string }>(
      'SELECT credential_id, public_key, counter, account_id FROM passkeys WHERE credential_id = ?',
      body.response.id,
    );
    // With one passkey domain shared by every server, the phone may offer a passkey that belongs to another album.
    if (!passkey) throw new HttpError(404, 'That passkey does not belong to this server.');

    const { rpId, origins } = passkeyDomain(p);
    const result = await verifyAuthenticationResponse({
      response: body.response,
      expectedChallenge: await boundChallenge(p, c, challenge.nonce),
      expectedOrigin: origins,
      expectedRPID: rpId,
      credential: { id: passkey.credential_id, publicKey: fromBase64url(passkey.public_key), counter: passkey.counter },
    }).catch((error: Error) => {
      throw new HttpError(401, `Passkey sign-in failed: ${error.message}`);
    });
    if (!result.verified) throw new HttpError(401, 'Passkey sign-in failed.');

    await p.db.run('UPDATE passkeys SET counter = ?, last_used_at = ? WHERE credential_id = ?', result.authenticationInfo.newCounter, now(), passkey.credential_id);
    return c.json({ accountId: passkey.account_id, secret: await createSession(p, passkey.account_id, body.deviceName), albumId: null }, 201);
  });
}

/** Routes for a signed-in device adding a passkey to its account. */
export function passkeyRegisterRoutes(app: Hono<AppEnv>, p: Platform) {
  /** A person's own passkeys, newest first. The id is only ever of use to its owner, for removing it. */
  app.get('/api/passkeys', async (c) => {
    const rows = await p.db.all<{ credential_id: string; name: string | null; created_at: number; last_used_at: number | null }>(
      'SELECT credential_id, name, created_at, last_used_at FROM passkeys WHERE account_id = ? ORDER BY created_at DESC',
      c.var.account.id,
    );
    return c.json({ passkeys: rows.map((row) => ({ id: row.credential_id, name: row.name, createdAt: row.created_at, lastUsedAt: row.last_used_at })) });
  });

  /** Stops a passkey signing in here. The phone's password manager still holds its copy, which is now useless. */
  app.delete('/api/passkeys/:id', async (c) => {
    const removed = await p.db.first('SELECT 1 FROM passkeys WHERE credential_id = ? AND account_id = ?', c.req.param('id'), c.var.account.id);
    if (!removed) throw new HttpError(404, 'No such passkey.');
    await p.db.run('DELETE FROM passkeys WHERE credential_id = ? AND account_id = ?', c.req.param('id'), c.var.account.id);
    return c.json({ removed: true });
  });

  app.post('/api/passkeys/register/options', async (c) => {
    const account = c.var.account;
    const existing = await p.db.all<{ credential_id: string }>('SELECT credential_id FROM passkeys WHERE account_id = ?', account.id);
    if (existing.length >= MAX_PASSKEYS_EACH) throw new HttpError(400, `You can keep up to ${MAX_PASSKEYS_EACH} passkeys. Remove one first.`);
    const membership = await p.db.first<{ name: string | null }>('SELECT name FROM members WHERE account_id = ? ORDER BY created_at LIMIT 1', account.id);
    const displayName = membership?.name ?? (account.isOwner ? 'Owner' : 'Member');
    const challenge = await issueChallenge(p, account.id);
    return c.json({
      ...challenge,
      // Standard WebAuthn creation options, minus the challenge, which the app derives itself.
      publicKey: {
        rp: { id: passkeyDomain(p).rpId, name: 'Reelatives' },
        // The server name is part of the label so passkeys for different servers can be told apart.
        user: { id: base64url(new TextEncoder().encode(account.id)), name: `${displayName} (${p.config.serverName})`, displayName },
        pubKeyCredParams: [{ type: 'public-key', alg: -7 }],
        authenticatorSelection: { residentKey: 'required', userVerification: 'required' },
        excludeCredentials: existing.map((row) => ({ type: 'public-key', id: row.credential_id })),
        attestation: 'none',
        timeout: 60_000,
      },
    });
  });

  app.post('/api/passkeys/register/verify', async (c) => {
    const account = c.var.account;
    const body = await readJson<{ challengeId?: unknown; response?: RegistrationResponseJSON; name?: unknown }>(c);
    if (!body.response) throw new HttpError(400, 'response is required.');
    const challenge = await spendChallenge(p, body.challengeId);
    if (challenge.account_id !== account.id) throw new HttpError(403, 'This challenge belongs to someone else.');

    const { rpId, origins } = passkeyDomain(p);
    const result = await verifyRegistrationResponse({
      response: body.response,
      expectedChallenge: await boundChallenge(p, c, challenge.nonce),
      expectedOrigin: origins,
      expectedRPID: rpId,
      supportedAlgorithmIDs: [-7],
    }).catch((error: Error) => {
      throw new HttpError(400, `Passkey was not accepted: ${error.message}`);
    });
    if (!result.verified) throw new HttpError(400, 'Passkey was not accepted.');

    const { credential } = result.registrationInfo;
    await p.db.run(
      'INSERT INTO passkeys (credential_id, account_id, public_key, counter, created_at, name) VALUES (?, ?, ?, ?, ?, ?)',
      credential.id,
      account.id,
      base64url(credential.publicKey),
      credential.counter,
      now(),
      cleanText(body.name, 80),
    );
    return c.json({ credentialId: credential.id }, 201);
  });
}
