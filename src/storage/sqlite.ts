import { mkdirSync } from "node:fs";
import path from "node:path";
import Database from "better-sqlite3";
import { AyakaRagError, StorageError } from "../errors.js";
import { errorMessage } from "../logging.js";
import { migrateDatabase } from "./migrations.js";

export type Db = Database.Database;

export { canonicalJson, parseJsonColumn } from "./json.js";
export {
  LEXICAL_BACKEND,
  LEXICAL_BM25_B,
  LEXICAL_BM25_K1,
  LEXICAL_TABLE_NAME,
  LEXICAL_TOKENIZER,
  type LexicalProjectionMetaInput,
  type LexicalRowInput,
  prepareDocumentLexicalRows,
  rebuildLexicalProjectionRows,
  replaceDocumentLexicalRows,
} from "./lexical-projection.js";
export { prepareCached } from "./statement-cache.js";

export function withTransaction<T>(db: Db, fn: () => T): T {
  try {
    return db.transaction(fn)();
  } catch (error) {
    if (error instanceof AyakaRagError) throw error;
    throw new StorageError(`SQLite transaction failed: ${errorMessage(error)}`, {
      code: "sqlite_error",
      cause: error,
    });
  }
}

export function closeDatabase(db: Db): void {
  if (!db.open) return;
  try {
    db.pragma("optimize");
  } catch {
    // Best-effort maintenance must not replace close errors or block shutdown.
  }
  if (db.open) db.close();
}

export function openDatabase(databasePath: string): Db {
  let db: Db | undefined;
  try {
    if (databasePath !== ":memory:") {
      const directory = path.dirname(databasePath);
      if (directory.length > 0 && directory !== ".") {
        mkdirSync(directory, { recursive: true });
      }
    }
    db = new Database(databasePath);
    db.pragma("journal_mode = WAL");
    db.pragma("foreign_keys = ON");
    db.pragma("busy_timeout = 30000");
    db.pragma("synchronous = NORMAL");
    db.pragma("cache_size = -16000");
    db.pragma("temp_store = MEMORY");
    db.pragma("journal_size_limit = 67108864");
    migrateDatabase(db);
    db.pragma("optimize=0x10002");
    return db;
  } catch (error) {
    if (db !== undefined) {
      try {
        db.close();
      } catch {
        // Preserve the original open/schema failure.
      }
    }
    if (error instanceof StorageError) throw error;
    throw new StorageError(
      `Failed to open SQLite database at ${databasePath}: ${errorMessage(error)}`,
      {
        code: "sqlite_error",
        cause: error,
      },
    );
  }
}
