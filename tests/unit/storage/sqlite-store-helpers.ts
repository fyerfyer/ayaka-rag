import path from "node:path";
import type { Block, Page } from "../../../src/adapters.js";
import { PROJECTION_CONFIG } from "../../../src/config/index.js";
import type { Table, TableCell } from "../../../src/contracts/documents.js";
import type { Chunk } from "../../../src/domain/chunks.js";
import type { StoredDocument } from "../../../src/domain/documents.js";
import {
  makeBlockId,
  makeChunkContentHash,
  makeChunkId,
  makeTableCellId,
  sha256Hex,
} from "../../../src/domain/ids.js";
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
    metadata: { tags: ["a", "b"], nested: { z: 1, a: 2 } },
    userMetadata: {},
    ...overrides,
  };
}

export function makePage(
  documentId: string,
  pageIndex: number,
  overrides: Partial<Page> = {},
): Page {
  return { documentId, pageIndex, width: 612, height: 792, ...overrides };
}

export function makeBlock(
  documentId: string,
  pageIndex: number,
  orderIndex: number,
  overrides: Partial<Block> = {},
): Block {
  return {
    id: makeBlockId(documentId, pageIndex, orderIndex),
    documentId,
    pageIndex,
    orderIndex,
    type: "text",
    text: `block ${pageIndex}-${orderIndex}`,
    sectionPath: ["Section"],
    bbox: [1, 2, 3, 4],
    level: null,
    metadata: { orderIndex },
    ...overrides,
  };
}

export function makeTable(
  id: string,
  documentId: string,
  blockId: string,
  pageIndex: number,
  overrides: Partial<Table> = {},
): Table {
  return {
    id,
    blockId,
    documentId,
    pageIndex,
    bbox: [0, 0, 200, 100],
    caption: "Table caption",
    footnotes: ["note one", "note two"],
    nRows: 2,
    nCols: 2,
    headerRows: 1,
    headerCols: 1,
    html: "<table><tr><th>A</th><th>B</th></tr></table>",
    markdown: "| A | B |\n|---|---|",
    unit: "",
    scale: 1,
    ...overrides,
  };
}

export function makeCell(
  tableId: string,
  documentId: string,
  rowIndex: number,
  colIndex: number,
  overrides: Partial<TableCell> = {},
): TableCell {
  return {
    id: makeTableCellId(tableId, rowIndex, colIndex),
    tableId,
    documentId,
    rowIndex,
    colIndex,
    rowSpan: 1,
    colSpan: 1,
    text: `cell ${rowIndex},${colIndex}`,
    isHeader: rowIndex === 0,
    rowHeaderPath: [],
    colHeaderPath: [],
    normalizedText: "",
    numberValue: null,
    unit: "",
    scale: 1,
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
    pages: [makePage(document.id, 0), makePage(document.id, 1, { height: null })],
    blocks: [
      makeBlock(document.id, 0, 0, {
        text: "First block",
        sectionPath: ["Intro", "Details"],
        bbox: [1.5, 2.5, 3.5, 4.5],
        level: 2,
        metadata: { bold: true, spans: [1, 2] },
      }),
      makeBlock(document.id, 0, 1, { bbox: null, level: null, metadata: {} }),
      makeBlock(document.id, 1, 0, { sectionPath: ["Intro", "Details"] }),
    ],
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

export function commitDoc(store: EvidenceStore, document: StoredDocument, chunks: Chunk[]): void {
  store.commitDocument(makeInput(document, chunks));
}

export function ftsRows(
  db: Db,
): Array<{ chunk_id: string; document_id: string; text: string; doc_title: string }> {
  return db
    .prepare("SELECT chunk_id, document_id, text, doc_title FROM chunks_fts_word ORDER BY chunk_id")
    .all() as Array<{ chunk_id: string; document_id: string; text: string; doc_title: string }>;
}

export interface SqliteStoreContext {
  workDir: string;
  dbPath: string;
  db: Db;
  store: EvidenceStore;
}

export function createSqliteStoreHarness() {
  const tempDir = createTempDirHarness("ayaka-rag-sqlite-");
  let workDir = "";
  let dbPath = "";
  let db: Db;
  let store: EvidenceStore;

  function setup(): SqliteStoreContext {
    workDir = tempDir.setup().workDir;
    dbPath = path.join(workDir, "nested", "kb", "store.sqlite");
    db = openDatabase(dbPath);
    store = new EvidenceStore(db);
    return { workDir, dbPath, db, store };
  }

  function cleanup(): void {
    if (db.open) db.close();
    tempDir.cleanup();
  }

  return { setup, cleanup };
}

export function createMigrationHarness() {
  return createTempDirHarness("ayaka-rag-migrations-");
}

export function createArtifactHarness() {
  return createTempDirHarness("ayaka-rag-artifacts-");
}
