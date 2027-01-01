import type Database from "better-sqlite3";
import type { Db } from "./sqlite.js";

const MAX_CACHED_STATEMENTS = 256;

const statementCaches = new WeakMap<object, Map<string, Database.Statement>>();

export function prepareCached(db: Db, sql: string): Database.Statement {
  let cache = statementCaches.get(db);
  if (cache === undefined) {
    cache = new Map<string, Database.Statement>();
    statementCaches.set(db, cache);
  }
  const cached = cache.get(sql);
  if (cached !== undefined) {
    // Refresh recency while keeping a bounded FIFO/LRU cache per connection.
    cache.delete(sql);
    cache.set(sql, cached);
    return cached;
  }
  const statement = db.prepare(sql);
  cache.set(sql, statement);
  if (cache.size > MAX_CACHED_STATEMENTS) {
    const oldest = cache.keys().next().value;
    if (oldest !== undefined) cache.delete(oldest);
  }
  return statement;
}
