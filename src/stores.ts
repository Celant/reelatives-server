import type { Platform, Purchases } from './platform';
import { base64url, fromBase64url, HttpError, now } from './util';

/*
 * Asking Apple and Google about a purchase. The app only ever hands over a reference (Apple's
 * transaction ID, Google's purchase token); what was bought, for which album and until when is
 * read from the store itself, so nothing the app says about a purchase is taken on trust.
 */

export type Store = 'apple' | 'google' | 'test';

export interface Bought {
  /** What the store knows this purchase by from now on. For an Apple plan, the first transaction of the subscription. */
  ref: string;
  product: string;
  /** The album the buyer's app said it was for when it paid, if the store kept that. */
  albumId: string | null;
  /** For a plan: when the time paid for so far runs out. Null for a gift. */
  expiresAt: number | null;
  /** A Google purchase token this one took over from, when a plan was changed. */
  replaces: string | null;
}

const TIMEOUT_MS = 8000;
const unavailable = () => new HttpError(503, 'The app store could not be reached to check this purchase. It has not been lost: try again in a moment.');
const refused = (message = 'The app store does not recognise this purchase.') => new HttpError(400, message);

const pem = (text: string) => fromBase64url(text.replace(/\\n/g, '').replace(/-----[A-Z ]+-----/g, '').replace(/\s+/g, '').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, ''));
const segment = (value: object) => base64url(new TextEncoder().encode(JSON.stringify(value)));

/** A signed token in the form both stores ask for. */
async function signedJwt(header: object, payload: object, privateKey: string, algorithm: Parameters<SubtleCrypto['importKey']>[2], sign: Parameters<SubtleCrypto['sign']>[0]): Promise<string> {
  const key = await crypto.subtle.importKey('pkcs8', pem(privateKey), algorithm, false, ['sign']);
  const body = `${segment(header)}.${segment(payload)}`;
  return `${body}.${base64url(await crypto.subtle.sign(sign, key, new TextEncoder().encode(body)))}`;
}

async function call(url: string, init: RequestInit): Promise<Response> {
  try {
    return await fetch(url, { ...init, signal: AbortSignal.timeout(TIMEOUT_MS) });
  } catch {
    throw unavailable();
  }
}

// ---- Apple ----

interface AppleTransaction {
  bundleId?: string;
  productId?: string;
  transactionId?: string;
  originalTransactionId?: string;
  expiresDate?: number;
  revocationDate?: number;
  appAccountToken?: string;
}

/** Purchases made by a TestFlight build or by App Review live on Apple's sandbox, so both are asked. */
const APPLE_HOSTS = ['https://api.storekit.itunes.apple.com', 'https://api.storekit-sandbox.itunes.apple.com'];

const bundleId = (p: Platform) => p.config.appleAppId.slice(p.config.appleAppId.indexOf('.') + 1);

async function appleGet(p: Platform, keys: NonNullable<Purchases['apple']>, path: string): Promise<Record<string, unknown>> {
  const at = Math.floor(now() / 1000);
  const token = await signedJwt(
    { alg: 'ES256', kid: keys.keyId, typ: 'JWT' },
    { iss: keys.issuerId, iat: at, exp: at + 300, aud: 'appstoreconnect-v1', bid: bundleId(p) },
    keys.privateKey,
    { name: 'ECDSA', namedCurve: 'P-256' },
    { name: 'ECDSA', hash: 'SHA-256' },
  );
  for (const host of APPLE_HOSTS) {
    const response = await call(host + path, { headers: { authorization: `Bearer ${token}` } });
    if (response.ok) return (await response.json()) as Record<string, unknown>;
    // Not known here: it may be a sandbox purchase, so ask there before giving up.
    if (response.status === 404 || response.status === 400) continue;
    if (response.status === 401) console.error('Apple refused the in-app purchase key. Check APPLE_IAP_ISSUER, APPLE_IAP_KEY_ID and APPLE_IAP_KEY.');
    throw unavailable();
  }
  throw refused();
}

/**
 * The payload of something Apple signed. The signature is not checked here because the text came
 * straight from Apple over TLS, in answer to a request made with this server's own key.
 */
function appleSigned(jws: unknown): AppleTransaction {
  try {
    return JSON.parse(new TextDecoder().decode(fromBase64url(String(jws).split('.')[1]))) as AppleTransaction;
  } catch {
    throw unavailable();
  }
}

async function appleVerify(p: Platform, keys: NonNullable<Purchases['apple']>, ref: string, plan: boolean): Promise<Bought> {
  if (!/^\d{1,40}$/.test(ref)) throw refused();
  const transaction = appleSigned((await appleGet(p, keys, `/inApps/v1/transactions/${ref}`)).signedTransactionInfo);
  if (transaction.bundleId !== bundleId(p) || !transaction.productId || !transaction.transactionId) throw refused();
  if (transaction.revocationDate) throw refused('This purchase was refunded.');
  return {
    ref: plan ? (transaction.originalTransactionId ?? transaction.transactionId) : transaction.transactionId,
    product: transaction.productId,
    albumId: transaction.appAccountToken?.toLowerCase() ?? null,
    expiresAt: plan ? (transaction.expiresDate ?? null) : null,
    replaces: null,
  };
}

/** When a plan's paid time now runs out, by Apple's latest word on the subscription. */
async function appleExpiry(p: Platform, keys: NonNullable<Purchases['apple']>, ref: string): Promise<number | null> {
  const status = (await appleGet(p, keys, `/inApps/v1/subscriptions/${ref}`)) as { data?: { lastTransactions?: { originalTransactionId?: string; signedTransactionInfo?: string }[] }[] };
  const last = (status.data ?? []).flatMap((group) => group.lastTransactions ?? []).find((entry) => entry.originalTransactionId === ref);
  if (!last) return null;
  const transaction = appleSigned(last.signedTransactionInfo);
  // A refund ends the paid time there and then.
  return transaction.revocationDate ? Math.min(transaction.revocationDate, transaction.expiresDate ?? transaction.revocationDate) : (transaction.expiresDate ?? null);
}

// ---- Google ----

const googleTokens = new Map<string, { value: string; expiresAt: number }>();

/** A short-lived token for one of Google's APIs, in the name of the service account. Kept until it is about to run out. */
export async function googleAccess(keys: { clientEmail: string; privateKey: string }, scope = 'https://www.googleapis.com/auth/androidpublisher'): Promise<string> {
  const cached = googleTokens.get(`${keys.clientEmail} ${scope}`);
  if (cached && cached.expiresAt > now() + 60_000) return cached.value;
  const at = Math.floor(now() / 1000);
  const assertion = await signedJwt(
    { alg: 'RS256', typ: 'JWT' },
    { iss: keys.clientEmail, scope, aud: 'https://oauth2.googleapis.com/token', iat: at, exp: at + 600 },
    keys.privateKey,
    { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' },
    'RSASSA-PKCS1-v1_5',
  );
  const response = await call('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion }),
  });
  const body = (await response.json().catch(() => null)) as { access_token?: string; expires_in?: number } | null;
  if (!response.ok || !body?.access_token) {
    console.error('Google refused the service account key. Check GOOGLE_PLAY_KEY.');
    throw unavailable();
  }
  googleTokens.set(`${keys.clientEmail} ${scope}`, { value: body.access_token, expiresAt: now() + (body.expires_in ?? 600) * 1000 });
  return body.access_token;
}

async function google(p: Platform, keys: NonNullable<Purchases['google']>, path: string, method: 'GET' | 'POST' = 'GET'): Promise<Record<string, unknown> | null> {
  const url = `https://androidpublisher.googleapis.com/androidpublisher/v3/applications/${encodeURIComponent(p.config.androidPackage)}/purchases/${path}`;
  const response = await call(url, { method, headers: { authorization: `Bearer ${await googleAccess(keys)}`, ...(method === 'POST' ? { 'content-type': 'application/json' } : {}) }, body: method === 'POST' ? '{}' : undefined });
  if (response.status === 400 || response.status === 404 || response.status === 410) return null;
  if (!response.ok) {
    if (response.status === 401 || response.status === 403) console.error('Google would not let the service account read purchases. It needs access to the app in Play Console.');
    throw unavailable();
  }
  return (await response.json().catch(() => ({}))) as Record<string, unknown>;
}

interface GoogleSubscription {
  subscriptionState?: string;
  acknowledgementState?: string;
  linkedPurchaseToken?: string;
  lineItems?: { productId?: string; expiryTime?: string }[];
  externalAccountIdentifiers?: { obfuscatedExternalAccountId?: string };
}

const googleLatest = (subscription: GoogleSubscription) => {
  const items = (subscription.lineItems ?? []).map((item) => ({ product: item.productId ?? '', expiresAt: Date.parse(item.expiryTime ?? '') })).filter((item) => item.product && Number.isFinite(item.expiresAt));
  return items.sort((a, b) => b.expiresAt - a.expiresAt)[0] ?? null;
};

async function googleVerify(p: Platform, keys: NonNullable<Purchases['google']>, product: string, ref: string, plan: boolean): Promise<Bought> {
  if (!/^[A-Za-z0-9._-]{20,2000}$/.test(ref)) throw refused();
  const token = encodeURIComponent(ref);
  if (plan) {
    const subscription = (await google(p, keys, `subscriptionsv2/tokens/${token}`)) as GoogleSubscription | null;
    const latest = subscription && googleLatest(subscription);
    if (!subscription || !latest) throw refused();
    if (subscription.subscriptionState === 'SUBSCRIPTION_STATE_PENDING') throw new HttpError(409, 'The payment has not gone through yet. The album will be marked as paid when it does.');
    // Google refunds a purchase nobody acknowledges within three days.
    if (subscription.acknowledgementState === 'ACKNOWLEDGEMENT_STATE_PENDING') await google(p, keys, `subscriptions/${encodeURIComponent(latest.product)}/tokens/${token}:acknowledge`, 'POST');
    return { ref, product: latest.product, albumId: subscription.externalAccountIdentifiers?.obfuscatedExternalAccountId?.toLowerCase() ?? null, expiresAt: latest.expiresAt, replaces: subscription.linkedPurchaseToken ?? null };
  }
  const bought = (await google(p, keys, `products/${encodeURIComponent(product)}/tokens/${token}`)) as { purchaseState?: number; obfuscatedExternalAccountId?: string } | null;
  if (!bought) throw refused();
  if (bought.purchaseState === 2) throw new HttpError(409, 'The payment has not gone through yet. The year will be added when it does.');
  if (bought.purchaseState !== 0) throw refused('This purchase was cancelled.');
  return { ref, product, albumId: bought.obfuscatedExternalAccountId?.toLowerCase() ?? null, expiresAt: null, replaces: null };
}

/** Marks a gift as used up, so the same person can give another year later. */
async function googleConsume(p: Platform, keys: NonNullable<Purchases['google']>, product: string, ref: string): Promise<void> {
  await google(p, keys, `products/${encodeURIComponent(product)}/tokens/${encodeURIComponent(ref)}:consume`, 'POST');
}

// ---- Both ----

/**
 * A pretend store for development, on when PURCHASES=test. The reference says what was bought:
 * "plan:<days>:<anything>" for a plan with that many days left (negative for one that has run
 * out), or "gift:<anything>" for a gift.
 */
function testVerify(product: string, ref: string, plan: boolean): Bought {
  const parts = ref.split(':');
  if (plan ? parts[0] !== 'plan' || !/^-?\d+$/.test(parts[1] ?? '') : parts[0] !== 'gift') throw refused();
  return { ref, product, albumId: null, expiresAt: plan ? now() + Number(parts[1]) * 24 * 60 * 60 * 1000 : null, replaces: null };
}

/** What a purchase really is, according to the store it was made in. Throws if the store does not know it. */
export async function verifyPurchase(p: Platform, store: Store, product: string, ref: string, plan: boolean): Promise<Bought> {
  const config = p.config.purchases;
  if (!config) throw new HttpError(404, 'Not found.');
  if (store === 'test' && config.test) return testVerify(product, ref, plan);
  if (store === 'apple' && config.apple) return appleVerify(p, config.apple, ref, plan);
  if (store === 'google' && config.google) return googleVerify(p, config.google, product, ref, plan);
  throw new HttpError(400, 'This server does not take payment through that app store.');
}

/** Once a gift is on the album. Never throws: the year has been given whether or not the store hears of it. */
export async function settleGift(p: Platform, store: Store, product: string, ref: string): Promise<void> {
  const keys = p.config.purchases?.google;
  if (store === 'google' && keys) await googleConsume(p, keys, product, ref).catch((error) => console.error('Could not mark a Google Play gift as used:', error));
}

/** When a plan's paid time runs out now: later than before if the store has renewed it. Null if the store no longer knows it. */
export async function planExpiry(p: Platform, store: Store, ref: string): Promise<number | null> {
  const config = p.config.purchases;
  if (store === 'apple' && config?.apple) return appleExpiry(p, config.apple, ref);
  if (store === 'google' && config?.google) {
    const subscription = (await google(p, config.google, `subscriptionsv2/tokens/${encodeURIComponent(ref)}`)) as GoogleSubscription | null;
    return (subscription && googleLatest(subscription)?.expiresAt) ?? null;
  }
  if (store === 'test' && config?.test) return testVerify('', ref, true).expiresAt;
  throw unavailable();
}
