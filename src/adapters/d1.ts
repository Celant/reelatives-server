import type { Db, Param, Statement } from '../platform';

/** Cloudflare's D1, which is SQLite behind an async API. */
export function d1Database(d1: D1Database): Db {
  const prepare = (sql: string, params: Param[]) => d1.prepare(sql).bind(...params);
  return {
    first: <T>(sql: string, ...params: Param[]) => prepare(sql, params).first<T>(),
    all: async <T>(sql: string, ...params: Param[]) => (await prepare(sql, params).all<T>()).results,
    run: async (sql: string, ...params: Param[]) => (await prepare(sql, params).run()).meta.changes,
    batch: async (statements: Statement[]) => {
      await d1.batch(statements.map((s) => prepare(s.sql, s.params)));
    },
  };
}
