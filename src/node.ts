import { mkdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { serve } from '@hono/node-server';

import { diskStorage } from './adapters/disk';
import { sqliteDatabase } from './adapters/sqlite';
import { createApp } from './app';
import { ownerExists } from './auth';
import { runMaintenance } from './maintenance';
import { type Platform, readConfig } from './platform';

/**
 * Entry point when the server runs as an ordinary Node process, for example in Docker.
 * Everything it stores goes in one folder: a SQLite file and the media.
 */
const dataDir = resolve(process.env.DATA_DIR ?? './data');
const migrationsDir = resolve(process.env.MIGRATIONS_DIR ?? join(dirname(fileURLToPath(import.meta.url)), '../migrations'));
const port = Number(process.env.PORT ?? 8787);

mkdirSync(join(dataDir, 'media'), { recursive: true });
const platform: Platform = {
  db: sqliteDatabase(join(dataDir, 'reelatives.db'), migrationsDir),
  storage: diskStorage(join(dataDir, 'media')),
  config: readConfig(process.env),
};

const server = serve({ fetch: createApp(platform).fetch, port }, async () => {
  const address = platform.config.publicUrl ?? `http://localhost:${port}`;
  console.log(`Reelatives server listening on port ${port}, storing data in ${dataDir}`);
  if (!(await ownerExists(platform))) console.log(`Nobody owns this server yet. Open ${address} in a browser to set it up.`);
});

const DAY_MS = 24 * 60 * 60 * 1000;
const maintain = () => runMaintenance(platform).catch((error) => console.error('Maintenance failed', error));
setTimeout(maintain, 60_000).unref();
setInterval(maintain, DAY_MS).unref();

for (const signal of ['SIGINT', 'SIGTERM'] as const) process.on(signal, () => server.close(() => process.exit(0)));
