import type { Hono } from 'hono';

import type { Platform } from './platform';
import { type AppEnv, HttpError, now, readJson, sha256Hex } from './util';

/**
 * Notifications go through Expo's push service, which hands them to Apple and Google. That
 * service sees the device token and the text, so the text never names a child or describes a
 * photo: it says that there is something new and which album it is in.
 */
const TOKEN = /^Expo(nent)?PushToken\[[A-Za-z0-9_-]{1,120}\]$/;
/** Someone adding thirty photos, or two people adding at once, should make one notification. */
const QUIET_MS = 5 * 60 * 1000;
const BATCH = 100;
const TIMEOUT_MS = 4000;

export type PushKind = 'new' | 'waiting' | 'comment' | 'report' | 'plan';

export function pushRoutes(app: Hono<AppEnv>, p: Platform) {
  /** Called by the app whenever it has permission to notify. The token belongs to this device's session. */
  app.put('/api/push-token', async (c) => {
    const body = await readJson<{ token?: unknown }>(c);
    const token = body.token === null ? null : typeof body.token === 'string' && TOKEN.test(body.token) ? body.token : undefined;
    if (token === undefined) throw new HttpError(400, 'token must be an Expo push token, or null to stop notifications.');
    const secret = (c.req.header('authorization') ?? '').slice('Bearer '.length);
    await p.db.run('UPDATE sessions SET push_token = ? WHERE secret_hash = ?', token, await sha256Hex(secret));
    return c.json({ ok: true });
  });
}

/**
 * Tells the given members, on every device they are signed in on, unless they were told about the
 * same kind of thing a moment ago. Never throws: a notification that fails must not fail the
 * upload that caused it.
 */
export async function notify(p: Platform, memberIds: string[], kind: PushKind, message: { title: string; body: string; url: string }): Promise<void> {
  if (!p.config.pushUrl || memberIds.length === 0) return;
  try {
    const due: string[] = [];
    // D1 allows 100 bound values in one query.
    for (let start = 0; start < memberIds.length; start += 80) {
      const chunk = memberIds.slice(start, start + 80);
      const recent = await p.db.all<{ member_id: string }>(
        `SELECT member_id FROM push_sent WHERE kind = ? AND sent_at > ? AND member_id IN (${chunk.map(() => '?').join(',')})`,
        kind,
        now() - QUIET_MS,
        ...chunk,
      );
      const told = new Set(recent.map((row) => row.member_id));
      due.push(...chunk.filter((id) => !told.has(id)));
    }
    const tokens = new Set<string>();
    for (let start = 0; start < due.length; start += 80) {
      const chunk = due.slice(start, start + 80);
      const rows = await p.db.all<{ member_id: string; push_token: string }>(
        `SELECT m.id AS member_id, s.push_token FROM sessions s JOIN members m ON m.account_id = s.account_id
         WHERE s.push_token IS NOT NULL AND m.id IN (${chunk.map(() => '?').join(',')})`,
        ...chunk,
      );
      for (const row of rows) tokens.add(row.push_token);
      // Only someone who was actually sent something has been told.
      const told = [...new Set(rows.map((row) => row.member_id))];
      if (told.length > 0) {
        await p.db.batch(
          told.map((id) => ({
            sql: 'INSERT INTO push_sent (member_id, kind, sent_at) VALUES (?, ?, ?) ON CONFLICT (member_id, kind) DO UPDATE SET sent_at = excluded.sent_at',
            params: [id, kind, now()],
          })),
        );
      }
    }
    const all = [...tokens];
    for (let start = 0; start < all.length; start += BATCH) await send(p, all.slice(start, start + BATCH), message);
  } catch (error) {
    console.error('Notification not sent:', error);
  }
}

async function send(p: Platform, tokens: string[], message: { title: string; body: string; url: string }): Promise<void> {
  const response = await fetch(p.config.pushUrl, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json' },
    body: JSON.stringify(tokens.map((to) => ({ to, title: message.title, body: message.body, sound: 'default', data: { url: message.url } }))),
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  if (!response.ok) return;
  const result = (await response.json().catch(() => null)) as { data?: { status?: string; details?: { error?: string } }[] } | null;
  // A phone that has removed the app is reported here, once. Forget its token so it is not tried again.
  const gone = tokens.filter((_, index) => result?.data?.[index]?.details?.error === 'DeviceNotRegistered');
  for (const token of gone) await p.db.run('UPDATE sessions SET push_token = NULL WHERE push_token = ?', token);
}
