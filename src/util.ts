import type { Context } from 'hono';

import type { Platform } from './platform';

export interface Account {
  id: string;
  /** The person who runs this server. They can create albums even when sign-up is closed. */
  isOwner: boolean;
}

export type AppEnv = { Variables: { account: Account } };
export type Ctx = Context<AppEnv>;

export class HttpError extends Error {
  constructor(
    readonly status: 400 | 401 | 403 | 404 | 409 | 410 | 500 | 503,
    message: string,
  ) {
    super(message);
  }
}

export function base64url(bytes: ArrayBuffer | Uint8Array): string {
  const view = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  let binary = '';
  for (const byte of view) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function fromBase64url(text: string): Uint8Array<ArrayBuffer> {
  const binary = atob(text.replace(/-/g, '+').replace(/_/g, '/'));
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
  return out;
}

export function randomToken(byteLength: number): string {
  return base64url(crypto.getRandomValues(new Uint8Array(byteLength)));
}

export async function sha256(text: string): Promise<ArrayBuffer> {
  return crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
}

export async function sha256Hex(text: string): Promise<string> {
  const digest = new Uint8Array(await sha256(text));
  return Array.from(digest, (b) => b.toString(16).padStart(2, '0')).join('');
}

export async function readJson<T>(c: Ctx): Promise<T> {
  try {
    const body: unknown = await c.req.json();
    if (typeof body !== 'object' || body === null) throw new Error('not an object');
    return body as T;
  } catch {
    throw new HttpError(400, 'Request body must be a JSON object.');
  }
}

/** A trimmed, non-empty string no longer than `max`, or null if the value is missing or blank. */
export function cleanText(value: unknown, max: number): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed ? trimmed.slice(0, max) : null;
}

/** This server's address as phones reach it, with no trailing slash. */
export function serverOrigin(p: Platform, c: Ctx): string {
  return p.config.publicUrl ?? new URL(c.req.url).origin;
}

/** The invite link for a token on this server. Everything after the # stays on the device. */
export function inviteLink(p: Platform, c: Ctx, token: string): string {
  const origin = new URL(serverOrigin(p, c));
  // https is assumed when the scheme is left out, which keeps real links short.
  const address = origin.protocol === 'https:' ? origin.host : origin.origin;
  return `https://${p.config.linkHost}/join#${address}/${token}`;
}

export const now = () => Date.now();
export const newId = () => crypto.randomUUID();
