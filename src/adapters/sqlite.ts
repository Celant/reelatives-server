import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import type { Db, Param, Statement } from '../platform';

/** A SQLite file on disk, using the SQLite built into Node. Applies any migrations not yet run. */
export function sqliteDatabase(file: string, migrationsDir: string): Db {
  const db = new DatabaseSync(file);
  db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;');
  db.exec('CREATE TABLE IF NOT EXISTS applied_migrations (name TEXT PRIMARY KEY, applied_at INTEGER NOT NULL)');

  const applied = new Set(db.prepare('SELECT name FROM applied_migrations').all().map((row) => row.name as string));
  for (const name of readdirSync(migrationsDir).filter((entry) => entry.endsWith('.sql')).sort()) {
    if (applied.has(name)) continue;
    db.exec('BEGIN');
    try {
      db.exec(readFileSync(join(migrationsDir, name), 'utf8'));
      db.prepare('INSERT INTO applied_migrations (name, applied_at) VALUES (?, ?)').run(name, Date.now());
      db.exec('COMMIT');
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
    console.log(`Applied migration ${name}`);
  }

  return {
    first: async <T>(sql: string, ...params: Param[]) => (db.prepare(sql).get(...params) as T | undefined) ?? null,
    all: async <T>(sql: string, ...params: Param[]) => db.prepare(sql).all(...params) as T[],
    run: async (sql: string, ...params: Param[]) => Number(db.prepare(sql).run(...params).changes),
    batch: async (statements: Statement[]) => {
      db.exec('BEGIN');
      try {
        for (const s of statements) db.prepare(s.sql).run(...s.params);
        db.exec('COMMIT');
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      }
    },
  };
}
