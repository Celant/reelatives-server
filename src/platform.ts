/*
 * Everything the server needs from wherever it runs. The routes only ever see these interfaces,
 * so the same code is a Cloudflare Worker (D1 and R2) or a Node process (a SQLite file and a
 * folder on disk). To run it somewhere new, implement these and write an entry file.
 */

export type Param = string | number | null;

export interface Statement {
  sql: string;
  params: Param[];
}

export const statement = (sql: string, ...params: Param[]): Statement => ({ sql, params });

/** A SQLite database. Both D1 and a local file speak the same SQL. */
export interface Db {
  first<T>(sql: string, ...params: Param[]): Promise<T | null>;
  all<T>(sql: string, ...params: Param[]): Promise<T[]>;
  /** Resolves to the number of rows changed. */
  run(sql: string, ...params: Param[]): Promise<number>;
  /** Runs every statement or none of them. */
  batch(statements: Statement[]): Promise<void>;
}

export interface StoredPart {
  partNumber: number;
  etag: string;
}

/** Where media files live. Files arrive in parts, so a large video never has to fit in one request. */
export interface Storage {
  /** Resolves to an upload ID to pass to the other multipart calls. */
  createMultipart(key: string, contentType: string): Promise<string>;
  /** Stores one part without buffering it. Resolves to an etag to hand back when completing. */
  putPart(key: string, uploadId: string, partNumber: number, body: ReadableStream<Uint8Array>, size: number): Promise<string>;
  /** Assembles the parts into the finished file. Resolves to its size in bytes. */
  completeMultipart(key: string, uploadId: string, parts: StoredPart[]): Promise<number>;
  abortMultipart(key: string, uploadId: string): Promise<void>;
  read(key: string, range?: { offset: number; length: number }): Promise<ReadableStream<Uint8Array> | null>;
  remove(key: string): Promise<void>;
}

export interface Config {
  serverName: string;
  /** Host of the invite link page, and the passkey domain. Fixed inside the published app. */
  linkHost: string;
  /** This server's address as phones reach it. Needed behind a reverse proxy; otherwise taken from the request. */
  publicUrl: string | null;
  /** Whether anyone may create an account and an album. Off for a family's own server. */
  openSignup: boolean;
  appleAppId: string;
  androidPackage: string;
  androidCertSha256: string[];
  passkeyExtraOrigins: string[];
  /** Where notifications are sent for delivery to phones: Expo's push service. Empty when a server sets PUSH_URL=off. */
  pushUrl: string;
  appStoreUrl: string;
  playStoreUrl: string;
  /** Lets whoever runs the server mint an owner link from the command line, and read reports sent to the server. */
  adminToken: string | null;
  /**
   * What a free album made by sign-up may hold: a number of photos and a length of video, counted
   * separately so that running out of video never stops photos. Null for no limit. Albums made by
   * the server's owner are never limited.
   */
  freePhotos: number | null;
  freeVideoMs: number | null;
  /** An optional ceiling on a free album in bytes, on top of the two above. Null for none. */
  albumBytes: number | null;
  /** The most a paid album may hold, in bytes. Null for no limit. */
  paidBytes: number | null;
  /** How many accounts one network address may create in a day, and how many the whole server may. */
  signupsPerAddress: number;
  signupsPerDay: number;
  /** Where to send a line of text when a report arrives for the server. Any chat or notification webhook that accepts {"text": "..."}. */
  reportWebhook: string;
  /** Where the terms and privacy policy can be read. Shown before sign-up. */
  termsUrl: string;
  privacyUrl: string;
  /** Taking payment for albums through the app stores. Null unless PURCHASES switches it on. */
  purchases: Purchases | null;
  /** Asking a phone to prove it is the published app before it may sign up. Null unless DEVICE_CHECK switches it on. */
  deviceCheck: DeviceCheck | null;
}

export interface DeviceCheck {
  /**
   * optional: a proof is checked when one is sent, and a phone that sends none is let through.
   * required: no proof, no account. test: required, and believes a pretend proof. For development only.
   */
  mode: 'optional' | 'required' | 'test';
  /** For Android: the Google Cloud project linked to the app in Play Console, and a service account that may use the Play Integrity API. */
  google: { project: string; clientEmail: string; privateKey: string } | null;
}

export interface Purchases {
  /** PURCHASES=test: believes whatever the app says it bought. For development only. */
  test: boolean;
  /** The product IDs as created in App Store Connect and Play Console, the same in both. */
  monthly: string;
  yearly: string;
  gift: string;
  /** An App Store Connect in-app purchase key, for asking Apple about a purchase. */
  apple: { issuerId: string; keyId: string; privateKey: string } | null;
  /** A Google service account that may read the app's purchases. */
  google: { clientEmail: string; privateKey: string } | null;
}

export interface Platform {
  db: Db;
  storage: Storage;
  config: Config;
}

/** The link host built into the published app. A self-hosted server keeps this default. */
export const DEFAULT_LINK_HOST = 'reelatives.com';

const list = (value: string | undefined) =>
  (value ?? '')
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean);

/** Reads settings from environment variables (Node) or Worker vars (Cloudflare). All are optional. */
function readGoogleKey(text: (name: string) => string): { clientEmail: string; privateKey: string } | null {
  try {
    const key = JSON.parse(text('GOOGLE_PLAY_KEY') || 'null') as { client_email?: unknown; private_key?: unknown } | null;
    if (key && typeof key.client_email === 'string' && typeof key.private_key === 'string') return { clientEmail: key.client_email, privateKey: key.private_key };
  } catch {
    console.error('GOOGLE_PLAY_KEY is not the JSON of a service account key, so nothing that asks Google Play will work.');
  }
  return null;
}

function readDeviceCheck(text: (name: string) => string): DeviceCheck | null {
  const mode = text('DEVICE_CHECK');
  if (mode !== 'optional' && mode !== 'required' && mode !== 'test') return null;
  const key = readGoogleKey(text);
  const project = text('GOOGLE_CLOUD_PROJECT_NUMBER');
  return { mode, google: key && /^\d+$/.test(project) ? { project, ...key } : null };
}

function readPurchases(text: (name: string) => string): Purchases | null {
  const mode = text('PURCHASES');
  if (mode !== 'on' && mode !== 'test') return null;
  const google = readGoogleKey(text);
  const apple = text('APPLE_IAP_ISSUER') && text('APPLE_IAP_KEY_ID') && text('APPLE_IAP_KEY') ? { issuerId: text('APPLE_IAP_ISSUER'), keyId: text('APPLE_IAP_KEY_ID'), privateKey: text('APPLE_IAP_KEY') } : null;
  return {
    test: mode === 'test',
    monthly: text('PLAN_MONTHLY_PRODUCT') || 'plan_monthly',
    yearly: text('PLAN_YEARLY_PRODUCT') || 'plan_yearly',
    gift: text('GIFT_PRODUCT') || 'gift_year',
    apple,
    google,
  };
}

export function readConfig(vars: Record<string, unknown>): Config {
  const text = (name: string) => (typeof vars[name] === 'string' ? (vars[name] as string).trim() : '');
  const count = (name: string, fallback: number) => (/^\d+$/.test(text(name)) ? Number(text(name)) : fallback);
  const openSignup = text('OPEN_SIGNUP') === 'true';
  return {
    serverName: text('SERVER_NAME') || 'Reelatives',
    linkHost: text('LINK_HOST') || DEFAULT_LINK_HOST,
    publicUrl: text('PUBLIC_URL').replace(/\/+$/, '') || null,
    openSignup,
    appleAppId: text('APPLE_APP_ID') || 'AA6U7S22VW.io.outpostgroup.reelatives',
    androidPackage: text('ANDROID_PACKAGE') || 'io.outpostgroup.reelatives',
    androidCertSha256: list(text('ANDROID_CERT_SHA256')),
    passkeyExtraOrigins: list(text('PASSKEY_EXTRA_ORIGINS')),
    appStoreUrl: text('APP_STORE_URL'),
    playStoreUrl: text('PLAY_STORE_URL'),
    adminToken: text('ADMIN_TOKEN') || null,
    // Once anyone can sign up: 10,000 photos and two hours of video for free. No limit on a family's own server.
    freePhotos: count('FREE_PHOTOS', openSignup ? 10_000 : 0) || null,
    freeVideoMs: count('FREE_VIDEO_MINUTES', openSignup ? 120 : 0) * 60_000 || null,
    albumBytes: count('ALBUM_BYTES', 0) || null,
    paidBytes: count('PAID_BYTES', openSignup ? 100 * 1024 ** 3 : 0) || null,
    signupsPerAddress: count('SIGNUPS_PER_ADDRESS', 10),
    signupsPerDay: count('SIGNUPS_PER_DAY', 300),
    reportWebhook: text('REPORT_WEBHOOK'),
    termsUrl: text('TERMS_URL'),
    privacyUrl: text('PRIVACY_URL'),
    purchases: readPurchases(text),
    // Only means anything where anyone can sign up.
    deviceCheck: openSignup ? readDeviceCheck(text) : null,
    pushUrl: text('PUSH_URL') === 'off' ? '' : text('PUSH_URL') || 'https://exp.host/--/api/v2/push/send',
  };
}
