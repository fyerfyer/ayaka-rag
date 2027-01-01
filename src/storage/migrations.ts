import { StorageError } from "../errors.js";
import { errorMessage } from "../logging.js";
import { rebuildDocumentDigests } from "./digest-state.js";
import { finalizeChunkHash, finalizeCorpusHash, finalizeDenseTextHash } from "./digests.js";
import { rebuildLexicalProjectionRows } from "./lexical-projection.js";
import { computeIndexVersion, readManifest, writeManifest } from "./manifest.js";
import type { Db } from "./sqlite.js";

export const SCHEMA_VERSION = 5;

interface Migration {
  version: number;
  sql: string;
  up?: (db: Db) => void;
}

const INITIAL_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS documents (
  id TEXT PRIMARY KEY,
  source_path TEXT NOT NULL,
  source_hash TEXT NOT NULL UNIQUE,
  filename TEXT NOT NULL,
  title TEXT NOT NULL,
  page_count INTEGER NOT NULL,
  parser_version TEXT,
  parser_fingerprint TEXT,
  normalizer_version TEXT,
  created_at TEXT NOT NULL,
  metadata_json TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS pages (
  document_id TEXT NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
  page_index INTEGER NOT NULL,
  width REAL,
  height REAL,
  PRIMARY KEY (document_id, page_index)
);

CREATE TABLE IF NOT EXISTS blocks (
  id TEXT PRIMARY KEY,
  document_id TEXT NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
  page_index INTEGER NOT NULL,
  order_index INTEGER NOT NULL,
  type TEXT NOT NULL,
  text TEXT NOT NULL,
  section_path TEXT NOT NULL,
  bbox TEXT,
  level INTEGER,
  metadata_json TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_blocks_document_page_order
  ON blocks(document_id, page_index, order_index);

CREATE TABLE IF NOT EXISTS tables (
  id TEXT PRIMARY KEY,
  block_id TEXT NOT NULL,
  document_id TEXT NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
  page_index INTEGER NOT NULL,
  bbox TEXT,
  caption TEXT NOT NULL,
  footnotes TEXT NOT NULL,
  n_rows INTEGER NOT NULL,
  n_cols INTEGER NOT NULL,
  header_rows INTEGER NOT NULL,
  header_cols INTEGER NOT NULL,
  html TEXT NOT NULL,
  markdown TEXT NOT NULL,
  unit TEXT NOT NULL,
  scale REAL NOT NULL
);

CREATE TABLE IF NOT EXISTS table_cells (
  id TEXT PRIMARY KEY,
  table_id TEXT NOT NULL REFERENCES tables(id) ON DELETE CASCADE,
  document_id TEXT NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
  row_index INTEGER NOT NULL,
  col_index INTEGER NOT NULL,
  row_span INTEGER NOT NULL,
  col_span INTEGER NOT NULL,
  text TEXT NOT NULL,
  is_header INTEGER NOT NULL,
  row_header_path TEXT NOT NULL,
  col_header_path TEXT NOT NULL,
  normalized_text TEXT NOT NULL,
  number_value REAL,
  unit TEXT NOT NULL,
  scale REAL NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_table_cells_table_row_col
  ON table_cells(table_id, row_index, col_index);

CREATE TABLE IF NOT EXISTS chunks (
  id TEXT PRIMARY KEY,
  document_id TEXT NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
  chunk_index INTEGER NOT NULL,
  text TEXT NOT NULL,
  embedding_text TEXT NOT NULL,
  page_start INTEGER NOT NULL,
  page_end INTEGER NOT NULL,
  section_path TEXT NOT NULL,
  block_ids TEXT NOT NULL,
  chunk_type TEXT NOT NULL,
  content_hash TEXT NOT NULL,
  table_id TEXT,
  cell_ids TEXT NOT NULL,
  row_index INTEGER,
  header_path TEXT NOT NULL,
  unit TEXT NOT NULL,
  metadata_json TEXT NOT NULL,
  UNIQUE (document_id, chunk_index)
);

CREATE INDEX IF NOT EXISTS idx_chunks_document_chunk_index
  ON chunks(document_id, chunk_index);

CREATE VIRTUAL TABLE IF NOT EXISTS chunks_fts_word USING fts5(
  chunk_id UNINDEXED,
  document_id UNINDEXED,
  text,
  section_path,
  doc_title,
  tokenize='porter unicode61'
);

CREATE TABLE IF NOT EXISTS lexical_projection_meta (
  table_name TEXT PRIMARY KEY,
  backend TEXT NOT NULL,
  tokenizer TEXT NOT NULL,
  k1 REAL NOT NULL,
  b REAL NOT NULL,
  chunk_hash TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS index_manifest (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  manifest_json TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
`;

const INGEST_JOBS_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS ingest_jobs (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  id TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  data_json TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('waiting','delayed','active','completed','failed')),
  attempts INTEGER NOT NULL DEFAULT 0,
  max_attempts INTEGER NOT NULL,
  backoff_delay_ms INTEGER NOT NULL,
  run_at INTEGER NOT NULL,
  progress_json TEXT,
  result_json TEXT,
  failed_reason TEXT,
  cancelled INTEGER NOT NULL DEFAULT 0,
  cancel_reason TEXT,
  stalled_count INTEGER NOT NULL DEFAULT 0,
  lease_owner TEXT,
  lease_expires_at INTEGER,
  created_at INTEGER NOT NULL,
  started_at INTEGER,
  finished_at INTEGER
);

CREATE INDEX IF NOT EXISTS idx_ingest_jobs_ready
  ON ingest_jobs(state, run_at, seq);

CREATE INDEX IF NOT EXISTS idx_ingest_jobs_retention
  ON ingest_jobs(state, seq);
`;

const DOCUMENT_VERSIONING_SQL = `
ALTER TABLE documents ADD COLUMN version INTEGER NOT NULL DEFAULT 1;
CREATE INDEX IF NOT EXISTS idx_documents_source_path ON documents(source_path);
`;

const DOCUMENT_USER_METADATA_SQL = `
ALTER TABLE documents ADD COLUMN user_metadata_json TEXT NOT NULL DEFAULT '{}';
`;

const STORAGE_INCREMENTAL_MAINTENANCE_SQL = `
ALTER TABLE lexical_projection_meta ADD COLUMN row_count INTEGER NOT NULL DEFAULT 0;

CREATE TABLE IF NOT EXISTS lexical_projection_rowids (
  chunk_id TEXT PRIMARY KEY,
  rowid INTEGER NOT NULL UNIQUE
);

CREATE TABLE IF NOT EXISTS document_digests (
  document_id TEXT PRIMARY KEY REFERENCES documents(id) ON DELETE CASCADE,
  corpus_digest TEXT NOT NULL,
  chunk_digest TEXT NOT NULL,
  dense_digest TEXT NOT NULL,
  chunk_count INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS projection_state (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  corpus_sum TEXT NOT NULL,
  chunk_sum TEXT NOT NULL,
  dense_sum TEXT NOT NULL,
  document_count INTEGER NOT NULL,
  chunk_count INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_chunks_table_row
  ON chunks(table_id, row_index) WHERE chunk_type = 'table_row';

CREATE INDEX IF NOT EXISTS idx_tables_document
  ON tables(document_id);

CREATE INDEX IF NOT EXISTS idx_table_cells_document
  ON table_cells(document_id);

DROP INDEX IF EXISTS idx_chunks_document_chunk_index;
`;

function backfillStorageIncrementalMaintenance(db: Db): void {
  const state = rebuildDocumentDigests(db);
  const chunkHash = finalizeChunkHash(state);
  rebuildLexicalProjectionRows(db, {
    chunkHash,
    keepAbsentMeta: state.documentCount === 0,
  });
  const manifest = readManifest(db);
  if (manifest === null) return;
  const corpusHash = finalizeCorpusHash(state);
  const denseTextHash = finalizeDenseTextHash(state);
  const indexVersion = computeIndexVersion({
    embeddingModel: manifest.embedding.model,
    vectorStoreName: manifest.vectorStore.name,
    vectorStoreCollection: manifest.vectorStore.collection,
    corpusHash,
    chunkHash,
    denseTextHash,
    chunkingHash: manifest.chunkingHash,
    embeddingDimension: manifest.embedding.dimension,
  });
  writeManifest(db, {
    ...manifest,
    corpusHash,
    chunkHash,
    denseTextHash,
    indexVersion,
  });
}

export const MIGRATIONS: readonly Migration[] = [
  { version: 1, sql: INITIAL_SCHEMA_SQL },
  { version: 2, sql: INGEST_JOBS_SCHEMA_SQL },
  { version: 3, sql: DOCUMENT_VERSIONING_SQL },
  { version: 4, sql: DOCUMENT_USER_METADATA_SQL },
  {
    version: 5,
    sql: STORAGE_INCREMENTAL_MAINTENANCE_SQL,
    up: backfillStorageIncrementalMaintenance,
  },
];

function validateMigrations(migrations: readonly Migration[]): void {
  if (migrations.length === 0) {
    throw new StorageError("Database migration list must not be empty", {
      code: "schema_mismatch",
    });
  }
  for (let index = 0; index < migrations.length; index += 1) {
    const migration = migrations[index];
    const expectedVersion = index + 1;
    if (
      migration === undefined ||
      !Number.isInteger(migration.version) ||
      migration.version !== expectedVersion ||
      typeof migration.sql !== "string" ||
      (migration.sql.trim().length === 0 && typeof migration.up !== "function")
    ) {
      throw new StorageError(
        `Invalid database migration list: expected sequential version ${expectedVersion}`,
        { code: "schema_mismatch" },
      );
    }
  }
}

export function migrateDatabase(db: Db, migrations: readonly Migration[] = MIGRATIONS): void {
  validateMigrations(migrations);
  const latestVersion = migrations[migrations.length - 1]?.version ?? 0;
  const currentVersion = Number(db.pragma("user_version", { simple: true }));
  if (!Number.isInteger(currentVersion) || currentVersion < 0) {
    throw new StorageError(`Invalid database schema version ${currentVersion}`, {
      code: "schema_mismatch",
    });
  }
  if (currentVersion > latestVersion) {
    throw new StorageError(
      `Database schema version ${currentVersion} is newer than supported version ${latestVersion}; use a compatible ayaka-rag version or a new dataDir`,
      { code: "schema_mismatch" },
    );
  }
  const pending = migrations.filter((migration) => migration.version > currentVersion);
  if (pending.length === 0) return;

  try {
    db.transaction(() => {
      for (const migration of pending) {
        if (migration.sql.trim().length > 0) {
          db.exec(migration.sql);
        }
        migration.up?.(db);
        db.pragma(`user_version = ${migration.version}`);
      }
    })();
  } catch (error) {
    throw new StorageError(`Database migration failed: ${errorMessage(error)}`, {
      code: "sqlite_error",
      cause: error,
    });
  }
}
