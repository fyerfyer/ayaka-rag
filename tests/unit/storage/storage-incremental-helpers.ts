import path from "node:path";
import { expect } from "vitest";
import { PROJECTION_CONFIG } from "../../../src/config/index.js";
import type { Chunk } from "../../../src/domain/chunks.js";
import type { StoredDocument } from "../../../src/domain/documents.js";
import {
  makeBlockId,
  makeChunkContentHash,
  makeChunkId,
  sha256Hex,
} from "../../../src/domain/ids.js";
import { computeCanonicalDigestState } from "../../../src/storage/digest-state.js";
import {
  finalizeChunkHash,
  finalizeCorpusHash,
  finalizeDenseTextHash,
} from "../../../src/storage/digests.js";
import { type CommitDocumentInput, EvidenceStore } from "../../../src/storage/evidence/index.js";
import { type Db, openDatabase } from "../../../src/storage/sqlite.js";
import { createTempDirHarness } from "../../helpers/temp-dir.js";

export function makeDoc(id: string, overrides: Partial<StoredDocument> = {}): StoredDocument {
  return {
    id,
    version: 1,
    sourcePath: `/tmp/sources/${id}.pdf`,
    sourceHash: sha256Hex(`source-${id}`),
    filename: `${id}.pdf`,
    title: `Title ${id}`,
    pageCount: 2,
    parserVersion: "mineru-2026",
    parserFingerprint: "fingerprint-1",
    normalizerVersion: "2",
    createdAt: "2026-12-24T00:00:00Z",
    metadata: {},
    userMetadata: {},
    ...overrides,
  };
}

export function makeChunk(
  documentId: string,
  chunkIndex: number,
  text: string,
  overrides: Partial<Chunk> = {},
): Chunk {
  return {
    id: makeChunkId(documentId, chunkIndex),
    documentId,
    chunkIndex,
    text,
    embeddingText: text,
    pageStart: 0,
    pageEnd: 0,
    sectionPath: ["Section"],
    blockIds: [makeBlockId(documentId, 0, 0)],
    chunkType: "text",
    contentHash: makeChunkContentHash(text),
    tableId: null,
    cellIds: [],
    rowIndex: null,
    headerPath: [],
    unit: "",
    metadata: { chunkIndex },
    ...overrides,
  };
}

export function makeInput(
  document: StoredDocument,
  chunks: Chunk[],
  overrides: Partial<CommitDocumentInput> = {},
): CommitDocumentInput {
  return {
    document,
    pages: [],
    blocks: [],
    tables: [],
    cells: [],
    chunks,
    chunking: { strategy: "section_max", maxChars: 1800, maxEmbeddingChars: 12000 },
    chunkingHash: "chunking-hash-v1",
    embedding: { model: "embed-model", normalize: true, dimension: 4 },
    vectorStore: { name: "qdrant", collection: "ayaka_chunks" },
    projections: PROJECTION_CONFIG,
    ...overrides,
  };
}

export function commitDoc(
  store: EvidenceStore,
  document: StoredDocument,
  chunks: Chunk[],
  overrides: Partial<CommitDocumentInput> = {},
): void {
  store.commitDocument(makeInput(document, chunks, overrides));
}

export interface FtsRowSnapshot {
  rowid: number;
  chunk_id: string;
  document_id: string;
  text: string;
  section_path: string;
  doc_title: string;
}

export function ftsSnapshot(db: Db): FtsRowSnapshot[] {
  return db
    .prepare(
      `SELECT rowid, chunk_id, document_id, text, section_path, doc_title
       FROM chunks_fts_word ORDER BY chunk_id`,
    )
    .all() as FtsRowSnapshot[];
}

export interface SnapshotState {
  fts: FtsRowSnapshot[];
  mapping: Array<{ chunk_id: string; rowid: number }>;
  meta: Record<string, unknown> | undefined;
  digests: Array<Record<string, unknown>>;
  projectionState: Record<string, unknown> | undefined;
  manifest: Record<string, unknown> | undefined;
  chunks: Array<{ id: string; document_id: string; content_hash: string; embedding_text: string }>;
}

export function snapshotState(db: Db): SnapshotState {
  return {
    fts: ftsSnapshot(db),
    mapping: db
      .prepare("SELECT chunk_id, rowid FROM lexical_projection_rowids ORDER BY chunk_id")
      .all() as Array<{ chunk_id: string; rowid: number }>,
    meta: db
      .prepare("SELECT * FROM lexical_projection_meta WHERE table_name = 'chunks_fts_word'")
      .get() as Record<string, unknown> | undefined,
    digests: db.prepare("SELECT * FROM document_digests ORDER BY document_id").all() as Array<
      Record<string, unknown>
    >,
    projectionState: db.prepare("SELECT * FROM projection_state WHERE id = 1").get() as
      | Record<string, unknown>
      | undefined,
    manifest: db.prepare("SELECT manifest_json FROM index_manifest WHERE id = 1").get() as
      | Record<string, unknown>
      | undefined,
    chunks: db
      .prepare(
        "SELECT id, document_id, content_hash, embedding_text FROM chunks ORDER BY document_id, chunk_index",
      )
      .all() as Array<{
      id: string;
      document_id: string;
      content_hash: string;
      embedding_text: string;
    }>,
  };
}

export function expectManifestMatchesCanonical(db: Db, store: EvidenceStore): void {
  const manifest = store.getManifest();
  if (manifest === null) throw new Error("expected manifest");
  const state = computeCanonicalDigestState(db);
  expect(manifest.corpusHash).toBe(finalizeCorpusHash(state));
  expect(manifest.chunkHash).toBe(finalizeChunkHash(state));
  expect(manifest.denseTextHash).toBe(finalizeDenseTextHash(state));
  expect(manifest.corpusHash).toBe(store.corpusHash());
  expect(manifest.chunkHash).toBe(store.chunkHash());
  expect(manifest.denseTextHash).toBe(store.denseTextHash());
}

export function createStorageIncrementalHarness() {
  const tempDir = createTempDirHarness("ayaka-rag-incremental-");
  let workDir = "";

  function openStore(name = "store.sqlite"): { db: Db; store: EvidenceStore } {
    const db = openDatabase(path.join(workDir, name));
    return { db, store: new EvidenceStore(db) };
  }

  function setup() {
    workDir = tempDir.setup().workDir;
    return { workDir };
  }

  function cleanup(): void {
    tempDir.cleanup();
  }

  return { setup, cleanup, openStore };
}
