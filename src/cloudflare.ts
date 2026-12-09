import type { Hono } from 'hono';

import { d1Database } from './adapters/d1';
import { r2Storage } from './adapters/r2';
import { createApp } from './app';
import { runMaintenance } from './maintenance';
import { type Platform, readConfig } from './platform';
import type { AppEnv } from './util';

/** Entry point when the server runs as a Cloudflare Worker. */
interface Env {
  DB: D1Database;
  MEDIA: R2Bucket;
  [setting: string]: unknown;
}

const platformFor = (env: Env): Platform => ({ db: d1Database(env.DB), storage: r2Storage(env.MEDIA), config: readConfig(env) });

// The bindings object is the same for every request an instance handles, so the app is built once.
const apps = new WeakMap<Env, Hono<AppEnv>>();

export default {
  fetch(request, env) {
    let app = apps.get(env);
    if (!app) apps.set(env, (app = createApp(platformFor(env))));
    return app.fetch(request);
  },
  scheduled(_event, env, ctx) {
    ctx.waitUntil(runMaintenance(platformFor(env)));
  },
} satisfies ExportedHandler<Env>;
