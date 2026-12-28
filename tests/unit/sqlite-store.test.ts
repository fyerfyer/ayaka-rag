import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { PROJECTION_CONFIG } from "../../src/config/index.js";
import { IndexNotReadyError, StorageError } from "../../src/errors.js";
import {
  type Block,
  type Chunk,
  type Document,
  makeBlockId,
  makeChunkContentHash,
  makeChunkId,
  makeTableCellId,
  type Page,
  sha256Hex,
  stableHashWithLength,
  type Table,
  type TableCell,
} from "../../src/models.js";
import { ArtifactStore } from "../../src/storage/artifacts.js";
import { type CommitDocumentInput, EvidenceStore } from "../../src/storage/evidence-store.js";
import { MIGRATIONS, migrateDatabase, SCHEMA_VERSION } from "../../src/storage/migrations.js";
import { type Db, openDatabase } from "../../src/storage/sqlite.js";

function makeDoc(id: string, overrides: Partial<Document> = {}): Document {
  return {
    id,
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
    ...overrides,
  };
}

function makePage(documentId: string, pageIndex: number, overrides: Partial<Page> = {}): Page {
  return { documentId, pageIndex, width: 612, height: 792, ...overrides };
}

function makeBlock(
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

function makeTable(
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

function makeCell(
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

function makeChunk(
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

function makeInput(
  document: Document,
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

function commitDoc(store: EvidenceStore, document: Document, chunks: Chunk[]): void {
  store.commitDocument(makeInput(document, chunks));
}

function ftsRows(
  db: Db,
): Array<{ chunk_id: string; document_id: string; text: string; doc_title: string }> {
  return db
    .prepare("SELECT chunk_id, document_id, text, doc_title FROM chunks_fts_word ORDER BY chunk_id")
    .all() as Array<{ chunk_id: string; document_id: string; text: string; doc_title: string }>;
}

describe("openDatabase", () => {
  let workDir: string;
  let dbPath: string;
  let db: Db;
  let store: EvidenceStore;

  beforeEach(() => {
    workDir = mkdtempSync(path.join(tmpdir(), "ayaka-rag-sqlite-"));
    dbPath = path.join(workDir, "nested", "kb", "store.sqlite");
    db = openDatabase(dbPath);
    store = new EvidenceStore(db);
  });

  afterEach(() => {
    if (db.open) db.close();
    rmSync(workDir, { recursive: true, force: true });
  });

  it("creates parent directories, WAL pragmas, and the v1 schema", () => {
    expect(existsSync(dbPath)).toBe(true);
    expect(db.pragma("journal_mode", { simple: true })).toBe("wal");
    expect(db.pragma("foreign_keys", { simple: true })).toBe(1);
    expect(db.pragma("busy_timeout", { simple: true })).toBe(30000);
    expect(db.pragma("synchronous", { simple: true })).toBe(1);
    expect(db.pragma("user_version", { simple: true })).toBe(SCHEMA_VERSION);

    const tables = (
      db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{
        name: string;
      }>
    ).map((row) => row.name);
    for (const expected of [
      "documents",
      "pages",
      "blocks",
      "tables",
      "table_cells",
      "chunks",
      "chunks_fts_word",
      "lexical_projection_meta",
      "index_manifest",
    ]) {
      expect(tables).toContain(expected);
    }
  });

  it("round-trips all canonical entities with JSON, arrays, nulls, and numbers", () => {
    const doc = makeDoc("doc-crud");
    store.upsertDocument(doc);
    expect(store.getDocument(doc.id)).toEqual(doc);
    expect(store.getDocumentByHash(doc.sourceHash)).toEqual(doc);
    expect(store.listDocuments()).toEqual([doc]);

    const pages = [
      makePage(doc.id, 0, { width: 612.5, height: null }),
      makePage(doc.id, 1, { width: null, height: 842 }),
    ];
    store.replacePages(doc.id, pages);
    expect(store.getPages(doc.id)).toEqual(pages);

    const blocks = [
      makeBlock(doc.id, 0, 0, {
        text: "First block",
        sectionPath: ["Intro", "Details"],
        bbox: [1.5, 2.5, 3.5, 4.5],
        level: 2,
        metadata: { bold: true, nested: { b: 2, a: 1 } },
      }),
      makeBlock(doc.id, 0, 1, { bbox: null, level: null, metadata: {} }),
      makeBlock(doc.id, 1, 0, { sectionPath: [] }),
    ];
    store.replaceBlocks(doc.id, blocks);
    expect(store.getBlocks(doc.id)).toEqual(blocks);

    const table1 = makeTable("t-one", doc.id, blocks[0]?.id ?? "b-none", 0, {
      footnotes: ["f1", "f2"],
      scale: 0.5,
    });
    const table2 = makeTable("t-two", doc.id, blocks[1]?.id ?? "b-none", 1, {
      bbox: null,
      html: "<table></table>",
      markdown: "",
    });
    const cells = [
      makeCell(table1.id, doc.id, 0, 0, { isHeader: true, rowSpan: 2, colSpan: 1 }),
      makeCell(table1.id, doc.id, 1, 1, {
        isHeader: false,
        numberValue: 42.5,
        normalizedText: "42.5",
        rowHeaderPath: ["Metric"],
        colHeaderPath: ["Value"],
      }),
    ];
    store.replaceTables(doc.id, [table1, table2], cells);
    expect(store.getTables(doc.id)).toEqual([table1, table2]);
    expect(store.getTables()).toEqual([table1, table2]);
    expect(store.getTableCells(table1.id)).toEqual(cells);
    expect(store.getAllTableCells()).toEqual(cells);

    const chunks = [
      makeChunk(doc.id, 0, "alpha beta", {
        embeddingText: "Title | Intro | alpha beta",
        pageStart: 0,
        pageEnd: 1,
        sectionPath: ["Intro"],
        blockIds: [blocks[0]?.id ?? "b-none", blocks[2]?.id ?? "b-none"],
        metadata: { chunkIndex: 0, custom: { list: [1, 2, 3] } },
      }),
      makeChunk(doc.id, 1, "gamma delta", {
        embeddingText: "Title | Intro | gamma delta",
        pageStart: 1,
        pageEnd: 1,
        metadata: {},
      }),
    ];
    store.replaceChunks(doc.id, chunks);
    expect(store.getChunks(doc.id)).toEqual(chunks);
    expect(store.getChunks()).toEqual(chunks);
    expect(store.getChunk(chunks[0]?.id ?? "")).toEqual(chunks[0]);
    expect(store.getChunk("missing")).toBeNull();
    expect(store.getChunksByIds([chunks[1]?.id ?? "", "missing", chunks[0]?.id ?? ""])).toEqual([
      chunks[1],
      chunks[0],
    ]);
    expect(store.getChunksByIds([])).toEqual([]);

    expect(store.counts()).toEqual({
      documents: 1,
      pages: 2,
      blocks: 3,
      tables: 2,
      tableCells: 2,
      chunks: 2,
    });
  });

  it("serializes JSON columns deterministically", () => {
    const docA = makeDoc("doc-json-a", {
      metadata: { z: 1, a: { y: 2, x: 1 }, list: [{ b: 1, a: 2 }] },
    });
    const docB = makeDoc("doc-json-b", {
      metadata: { list: [{ a: 2, b: 1 }], a: { x: 1, y: 2 }, z: 1 },
    });
    store.upsertDocument(docA);
    store.upsertDocument(docB);
    const rows = db.prepare("SELECT id, metadata_json FROM documents ORDER BY id").all() as Array<{
      id: string;
      metadata_json: string;
    }>;
    expect(rows[0]?.metadata_json).toBe(rows[1]?.metadata_json);
    expect(rows[0]?.metadata_json).toBe('{"a":{"x":1,"y":2},"list":[{"a":2,"b":1}],"z":1}');
  });

  it("replaces child rows without leaving stale records", () => {
    const doc = makeDoc("doc-replace");
    store.upsertDocument(doc);

    store.replacePages(doc.id, [makePage(doc.id, 0), makePage(doc.id, 1)]);
    store.replacePages(doc.id, [makePage(doc.id, 1)]);
    expect(store.getPages(doc.id).map((page) => page.pageIndex)).toEqual([1]);

    store.replaceBlocks(doc.id, [makeBlock(doc.id, 0, 0), makeBlock(doc.id, 0, 1)]);
    store.replaceBlocks(doc.id, [makeBlock(doc.id, 0, 1)]);
    expect(store.getBlocks(doc.id).map((block) => block.orderIndex)).toEqual([1]);

    const oldTable = makeTable("t-old", doc.id, makeBlockId(doc.id, 0, 1), 0);
    const oldCell = makeCell(oldTable.id, doc.id, 0, 0);
    store.replaceTables(doc.id, [oldTable], [oldCell]);
    const newTable = makeTable("t-new", doc.id, makeBlockId(doc.id, 0, 1), 0);
    const newCell = makeCell(newTable.id, doc.id, 0, 0, { text: "fresh" });
    store.replaceTables(doc.id, [newTable], [newCell]);
    expect(store.getTables(doc.id).map((table) => table.id)).toEqual([newTable.id]);
    expect(store.getTableCells(oldTable.id)).toEqual([]);
    expect(store.getAllTableCells()).toEqual([newCell]);

    store.replaceChunks(doc.id, [makeChunk(doc.id, 0, "a"), makeChunk(doc.id, 1, "b")]);
    store.replaceChunks(doc.id, [makeChunk(doc.id, 1, "b")]);
    expect(store.getChunks(doc.id).map((chunk) => chunk.chunkIndex)).toEqual([1]);
    expect(store.counts().chunks).toBe(1);
  });

  it("deletes documents with FK cascade and removes their FTS rows without touching manifest", () => {
    const doc1 = makeDoc("doc-del-1");
    const table = makeTable("t-del", doc1.id, makeBlockId(doc1.id, 0, 0), 0);
    const cell = makeCell(table.id, doc1.id, 0, 0);
    store.commitDocument(
      makeInput(doc1, [makeChunk(doc1.id, 0, "remove me")], {
        tables: [table],
        cells: [cell],
      }),
    );
    const doc2 = makeDoc("doc-del-2");
    store.commitDocument(makeInput(doc2, [makeChunk(doc2.id, 0, "keep me")]));
    const manifestBefore = store.getManifest();

    store.deleteDocument(doc1.id);

    expect(store.getDocument(doc1.id)).toBeNull();
    expect(store.getPages(doc1.id)).toEqual([]);
    expect(store.getBlocks(doc1.id)).toEqual([]);
    expect(store.getTables(doc1.id)).toEqual([]);
    expect(store.getAllTableCells()).toEqual([]);
    expect(store.getChunks(doc1.id)).toEqual([]);
    expect(store.getDocument(doc2.id)).toEqual(doc2);
    expect(store.getChunks(doc2.id)).toHaveLength(1);
    expect(store.counts()).toEqual({
      documents: 1,
      pages: 2,
      blocks: 3,
      tables: 0,
      tableCells: 0,
      chunks: 1,
    });
    expect(ftsRows(db).map((row) => row.document_id)).toEqual([doc2.id]);
    expect(store.getManifest()).toEqual(manifestBefore);
    expect(() => store.deleteDocument("doc-missing")).not.toThrow();
  });

  it("filters chunk ids by documentIds, pages, chunkTypes, and excludeChunkTypes", () => {
    const doc1 = makeDoc("doc-filter-1");
    const doc2 = makeDoc("doc-filter-2");
    const doc3 = makeDoc("doc-filter-3");
    const c1 = makeChunk(doc1.id, 0, "c1", { pageStart: 0, pageEnd: 1 });
    const c2 = makeChunk(doc1.id, 1, "c2", {
      pageStart: 2,
      pageEnd: 4,
      chunkType: "table_row" as unknown as Chunk["chunkType"],
    });
    const c3 = makeChunk(doc2.id, 0, "c3", { pageStart: 0, pageEnd: 0 });
    const c4 = makeChunk(doc2.id, 1, "c4", {
      pageStart: 3,
      pageEnd: 5,
      chunkType: "image" as unknown as Chunk["chunkType"],
    });
    const c5 = makeChunk(doc3.id, 0, "c5", {
      pageStart: 1,
      pageEnd: 2,
      chunkType: "table_row" as unknown as Chunk["chunkType"],
    });
    commitDoc(store, doc1, [c1, c2]);
    commitDoc(store, doc2, [c3, c4]);
    commitDoc(store, doc3, [c5]);

    const ids = (filters: Parameters<EvidenceStore["filterChunkIds"]>[0]): string[] =>
      [...store.filterChunkIds(filters)].sort();

    expect(ids({})).toEqual([c1.id, c2.id, c3.id, c4.id, c5.id].sort());
    expect(ids({ documentIds: [doc1.id] })).toEqual([c1.id, c2.id].sort());
    expect(ids({ documentIds: [doc1.id, doc3.id] })).toEqual([c1.id, c2.id, c5.id].sort());
    expect(ids({ documentIds: [] })).toEqual([]);
    expect(ids({ pages: [0] })).toEqual([c1.id, c3.id].sort());
    expect(ids({ pages: [4] })).toEqual([c2.id, c4.id].sort());
    expect(ids({ pages: [6] })).toEqual([]);
    expect(ids({ pages: [0, 4] })).toEqual([c1.id, c2.id, c3.id, c4.id].sort());
    expect(ids({ chunkTypes: ["table_row"] })).toEqual([c2.id, c5.id].sort());
    expect(ids({ chunkTypes: [] })).toEqual([]);
    expect(ids({ excludeChunkTypes: ["table_row"] })).toEqual([c1.id, c3.id, c4.id].sort());
    expect(ids({ excludeChunkTypes: ["image", "table_row"] })).toEqual([c1.id, c3.id].sort());
    expect(ids({ excludeChunkTypes: [] })).toEqual([c1.id, c2.id, c3.id, c4.id, c5.id].sort());
    expect(ids({ documentIds: [doc1.id], pages: [4], chunkTypes: ["table_row"] })).toEqual([c2.id]);
    expect(ids({ documentIds: [doc1.id], excludeChunkTypes: ["table_row"] })).toEqual([c1.id]);
  });

  it("computes deterministic corpus, chunk, and dense text hashes", () => {
    expect(store.corpusHash()).toMatch(/^[0-9a-f]{64}$/);
    expect(store.chunkHash()).toMatch(/^[0-9a-f]{64}$/);
    expect(store.denseTextHash()).toMatch(/^[0-9a-f]{64}$/);
    expect(store.corpusHash()).toBe(store.corpusHash());
    expect(store.chunkHash()).toBe(store.chunkHash());
    expect(store.denseTextHash()).toBe(store.denseTextHash());

    const doc1 = makeDoc("doc-hash-1");
    const doc2 = makeDoc("doc-hash-2");
    const d1c0 = makeChunk(doc1.id, 0, "alpha text", { embeddingText: "embed alpha" });
    const d1c1 = makeChunk(doc1.id, 1, "beta text", { embeddingText: "embed beta" });
    const d2c0 = makeChunk(doc2.id, 0, "gamma text", { embeddingText: "embed gamma" });

    const dbA = openDatabase(path.join(workDir, "hash-a.sqlite"));
    const storeA = new EvidenceStore(dbA);
    commitDoc(storeA, doc1, [d1c0, d1c1]);
    commitDoc(storeA, doc2, [d2c0]);

    const dbB = openDatabase(path.join(workDir, "hash-b.sqlite"));
    const storeB = new EvidenceStore(dbB);
    commitDoc(storeB, doc2, [d2c0]);
    commitDoc(storeB, doc1, [d1c1, d1c0]);

    expect(storeB.corpusHash()).toBe(storeA.corpusHash());
    expect(storeB.chunkHash()).toBe(storeA.chunkHash());
    expect(storeB.denseTextHash()).toBe(storeA.denseTextHash());
    expect(storeB.getManifest()?.indexVersion).toBe(storeA.getManifest()?.indexVersion);

    const dbC = openDatabase(path.join(workDir, "hash-c.sqlite"));
    const storeC = new EvidenceStore(dbC);
    commitDoc(storeC, doc1, [
      makeChunk(doc1.id, 0, "alpha text", { embeddingText: "different embed alpha" }),
      makeChunk(doc1.id, 1, "beta text", { embeddingText: "different embed beta" }),
    ]);
    commitDoc(storeC, doc2, [
      makeChunk(doc2.id, 0, "gamma text", { embeddingText: "different embed gamma" }),
    ]);
    expect(storeC.corpusHash()).toBe(storeA.corpusHash());
    expect(storeC.chunkHash()).toBe(storeA.chunkHash());
    expect(storeC.denseTextHash()).not.toBe(storeA.denseTextHash());
    expect(storeC.getManifest()?.indexVersion).not.toBe(storeA.getManifest()?.indexVersion);

    const dbD = openDatabase(path.join(workDir, "hash-d.sqlite"));
    const storeD = new EvidenceStore(dbD);
    commitDoc(storeD, doc1, [
      makeChunk(doc1.id, 0, "alpha changed", { embeddingText: "embed alpha" }),
      d1c1,
    ]);
    commitDoc(storeD, doc2, [d2c0]);
    expect(storeD.corpusHash()).not.toBe(storeA.corpusHash());
    expect(storeD.chunkHash()).not.toBe(storeA.chunkHash());
    expect(storeD.denseTextHash()).toBe(storeA.denseTextHash());
    expect(storeD.getManifest()?.indexVersion).not.toBe(storeA.getManifest()?.indexVersion);

    dbA.close();
    dbB.close();
    dbC.close();
    dbD.close();
  });

  it("commits a document atomically with FTS projection, metadata, and manifest", () => {
    const doc = makeDoc("doc-commit");
    const chunks = [
      makeChunk(doc.id, 0, "First chunk text", {
        sectionPath: ["Intro", "Details"],
        contentHash: "hash-0",
      }),
      makeChunk(doc.id, 1, "Second chunk text", {
        sectionPath: ["Intro"],
        contentHash: "hash-1",
      }),
    ];
    const result = store.commitDocument(makeInput(doc, chunks));

    expect(result.replaced).toBe(false);
    expect(result.oldChunks).toEqual([]);
    expect(result.manifest.manifestVersion).toBe(1);
    expect(result.manifest.counts).toEqual({ documents: 1, chunks: 2 });
    expect(result.manifest.lexical).toEqual({
      backend: "fts5_word_bm25",
      tokenizer: "porter unicode61",
      k1: 1.2,
      b: 0.75,
    });
    expect(result.manifest.corpusHash).toBe(store.corpusHash());
    expect(result.manifest.chunkHash).toBe(store.chunkHash());
    expect(result.manifest.denseTextHash).toBe(store.denseTextHash());
    expect(result.manifest.chunkingHash).toBe("chunking-hash-v1");
    expect(result.manifest.indexVersion).toBe(
      stableHashWithLength(
        32,
        "embed-model",
        "qdrant",
        "ayaka_chunks",
        result.manifest.corpusHash,
        result.manifest.chunkHash,
        result.manifest.denseTextHash,
        "chunking-hash-v1",
        4,
        "fts5_word_bm25",
        "porter unicode61",
      ),
    );
    expect(result.manifest.builtAt).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/);
    expect(store.getManifest()).toEqual(result.manifest);

    const rows = ftsRows(db);
    expect(rows).toHaveLength(2);
    expect(rows[0]).toEqual({
      chunk_id: chunks[0]?.id ?? "",
      document_id: doc.id,
      text: "first chunk text",
      doc_title: "title doc commit",
    });
    expect(rows[1]?.text).toBe("second chunk text");
    const meta = db
      .prepare(
        "SELECT backend, tokenizer, k1, b, chunk_hash FROM lexical_projection_meta WHERE table_name = 'chunks_fts_word'",
      )
      .get() as { backend: string; tokenizer: string; k1: number; b: number; chunk_hash: string };
    expect(meta.backend).toBe("fts5_word_bm25");
    expect(meta.tokenizer).toBe("porter unicode61");
    expect(meta.k1).toBe(1.2);
    expect(meta.b).toBe(0.75);
    expect(meta.chunk_hash).toBe(store.chunkHash());
  });

  it("rolls back document, children, FTS, and manifest when commitDocument fails", () => {
    const doc = makeDoc("doc-atomic", { title: "Original Title" });
    const oldChunks = [
      makeChunk(doc.id, 0, "original alpha"),
      makeChunk(doc.id, 1, "original beta"),
    ];
    const oldTable = makeTable("t-atomic-old", doc.id, makeBlockId(doc.id, 0, 0), 0);
    const oldCell = makeCell(oldTable.id, doc.id, 0, 0, { text: "old cell" });
    store.commitDocument(makeInput(doc, oldChunks, { tables: [oldTable], cells: [oldCell] }));

    const oldDoc = store.getDocument(doc.id);
    const oldPages = store.getPages(doc.id);
    const oldBlocks = store.getBlocks(doc.id);
    const oldTables = store.getTables(doc.id);
    const oldCells = store.getAllTableCells();
    const oldChunkRows = store.getChunks(doc.id);
    const oldManifest = store.getManifest();
    const oldFts = ftsRows(db);
    const oldMeta = db
      .prepare(
        "SELECT chunk_hash FROM lexical_projection_meta WHERE table_name = 'chunks_fts_word'",
      )
      .get() as { chunk_hash: string };
    const oldCounts = store.counts();

    const updatedDoc = makeDoc(doc.id, { title: "Broken New Title", metadata: { bad: true } });
    const newTable = makeTable("t-atomic-new", doc.id, makeBlockId(doc.id, 0, 0), 0, {
      caption: "new caption",
    });
    const newCell = makeCell(newTable.id, doc.id, 0, 0, { text: "new cell" });
    const brokenChunks = [
      makeChunk(doc.id, 0, "replacement alpha"),
      makeChunk(doc.id, 0, "replacement beta", { id: "c-atomic-duplicate-00001" }),
    ];
    const brokenInput = makeInput(updatedDoc, brokenChunks, {
      pages: [makePage(doc.id, 0, { width: 1, height: 1 })],
      blocks: [makeBlock(doc.id, 0, 0, { text: "broken block" })],
      tables: [newTable],
      cells: [newCell],
    });

    expect(() => store.commitDocument(brokenInput)).toThrow(StorageError);

    expect(store.getDocument(doc.id)).toEqual(oldDoc);
    expect(store.getPages(doc.id)).toEqual(oldPages);
    expect(store.getBlocks(doc.id)).toEqual(oldBlocks);
    expect(store.getTables(doc.id)).toEqual(oldTables);
    expect(store.getAllTableCells()).toEqual(oldCells);
    expect(store.getChunks(doc.id)).toEqual(oldChunkRows);
    expect(store.getManifest()).toEqual(oldManifest);
    expect(ftsRows(db)).toEqual(oldFts);
    expect(
      (
        db
          .prepare(
            "SELECT chunk_hash FROM lexical_projection_meta WHERE table_name = 'chunks_fts_word'",
          )
          .get() as { chunk_hash: string }
      ).chunk_hash,
    ).toBe(oldMeta.chunk_hash);
    expect(store.counts()).toEqual(oldCounts);
  });

  it("rolls back document, children, FTS, and manifest when a late manifest write fails", () => {
    const doc = makeDoc("doc-late-fail", { title: "Late Fail Original" });
    const oldChunk = makeChunk(doc.id, 0, "late fail original content");
    store.commitDocument(makeInput(doc, [oldChunk]));
    const oldDocument = store.getDocument(doc.id);
    const oldChunks = store.getChunks(doc.id);
    const oldManifest = store.getManifest();
    const oldFts = ftsRows(db);
    const oldMeta = db
      .prepare(
        "SELECT chunk_hash FROM lexical_projection_meta WHERE table_name = 'chunks_fts_word'",
      )
      .get() as { chunk_hash: string };
    const oldCounts = store.counts();

    db.exec(`
      CREATE TRIGGER fail_manifest_update
      BEFORE UPDATE ON index_manifest
      BEGIN
        SELECT RAISE(ABORT, 'manifest write failed');
      END;
    `);
    const replacement = makeChunk(doc.id, 0, "late fail replacement content");
    expect(() =>
      store.commitDocument(
        makeInput(makeDoc(doc.id, { title: "Late Fail Replacement" }), [replacement]),
      ),
    ).toThrow(StorageError);

    expect(store.getDocument(doc.id)).toEqual(oldDocument);
    expect(store.getChunks(doc.id)).toEqual(oldChunks);
    expect(store.getManifest()).toEqual(oldManifest);
    expect(ftsRows(db)).toEqual(oldFts);
    expect(
      (
        db
          .prepare(
            "SELECT chunk_hash FROM lexical_projection_meta WHERE table_name = 'chunks_fts_word'",
          )
          .get() as { chunk_hash: string }
      ).chunk_hash,
    ).toBe(oldMeta.chunk_hash);
    expect(store.counts()).toEqual(oldCounts);
    db.exec("DROP TRIGGER fail_manifest_update");
  });

  it("rejects commits with incompatible embedding/vector/chunking configuration and keeps the old state", () => {
    const doc = makeDoc("doc-incompatible");
    store.commitDocument(makeInput(doc, [makeChunk(doc.id, 0, "compatible baseline")]));
    const oldManifest = store.getManifest();
    const oldChunks = store.getChunks(doc.id);

    const mismatches: Array<Partial<CommitDocumentInput>> = [
      { embedding: { model: "other-model", normalize: true, dimension: 4 } },
      { embedding: { model: "embed-model", normalize: false, dimension: 4 } },
      { embedding: { model: "embed-model", normalize: true, dimension: 8 } },
      { vectorStore: { name: "qdrant", collection: "other_collection" } },
      { vectorStore: { name: "other-vector", collection: "ayaka_chunks" } },
      { chunkingHash: "other-chunking-hash" },
    ];
    for (const override of mismatches) {
      expect(() =>
        store.commitDocument(
          makeInput(makeDoc(doc.id), [makeChunk(doc.id, 0, "rejected change")], override),
        ),
      ).toThrow(IndexNotReadyError);
      expect(store.getManifest()).toEqual(oldManifest);
      expect(store.getChunks(doc.id)).toEqual(oldChunks);
    }
  });

  it("keeps existing embedding configuration when committing a no-chunks document", () => {
    const firstDoc = makeDoc("doc-with-chunks");
    store.commitDocument(makeInput(firstDoc, [makeChunk(firstDoc.id, 0, "vectorized content")]));
    const manifestWithChunks = store.getManifest();
    if (manifestWithChunks === null) throw new Error("expected manifest");

    const tableOnlyDoc = makeDoc("doc-table-only");
    const result = store.commitDocument(makeInput(tableOnlyDoc, []));
    expect(result.manifest.embedding).toEqual(manifestWithChunks.embedding);
    expect(result.manifest.vectorStore).toEqual(manifestWithChunks.vectorStore);
    expect(result.manifest.counts).toEqual({ documents: 2, chunks: 1 });
  });

  it("replaces a document and reports old chunk ids plus updated manifest counts", () => {
    const doc = makeDoc("doc-replace-commit", { title: "Version One" });
    const firstChunks = [
      makeChunk(doc.id, 0, "first alpha"),
      makeChunk(doc.id, 1, "first beta", { sectionPath: ["Old", "Path"] }),
    ];
    const firstResult = store.commitDocument(
      makeInput(doc, firstChunks, {
        tables: [makeTable("t-first", doc.id, makeBlockId(doc.id, 0, 0), 0)],
        cells: [makeCell("t-first", doc.id, 0, 0)],
      }),
    );
    expect(firstResult.replaced).toBe(false);
    expect(firstResult.oldChunks).toEqual([]);
    expect(firstResult.manifest.counts).toEqual({ documents: 1, chunks: 2 });

    const updatedDoc = makeDoc(doc.id, { title: "Version Two", metadata: { revised: true } });
    const newChunk = makeChunk(doc.id, 0, "second gamma");
    const secondResult = store.commitDocument(
      makeInput(updatedDoc, [newChunk], {
        blocks: [makeBlock(doc.id, 0, 0, { text: "new block" })],
      }),
    );

    expect(secondResult.replaced).toBe(true);
    expect(secondResult.oldChunks).toEqual(
      firstChunks.map((chunk) => ({
        chunkId: chunk.id,
        vectorHash: sha256Hex(chunk.embeddingText),
      })),
    );
    expect(secondResult.manifest.counts).toEqual({ documents: 1, chunks: 1 });
    expect(secondResult.manifest.indexVersion).not.toBe(firstResult.manifest.indexVersion);
    expect(secondResult.manifest.chunkHash).toBe(store.chunkHash());
    expect(store.getDocument(doc.id)).toEqual(updatedDoc);
    expect(store.getBlocks(doc.id).map((block) => block.text)).toEqual(["new block"]);
    expect(store.getTables(doc.id)).toEqual([]);
    expect(store.getAllTableCells()).toEqual([]);
    expect(store.getChunks(doc.id)).toEqual([newChunk]);
    expect(ftsRows(db)).toEqual([
      {
        chunk_id: newChunk.id,
        document_id: doc.id,
        text: "second gamma",
        doc_title: "version two",
      },
    ]);
    expect(store.getManifest()).toEqual(secondResult.manifest);

    const secondDoc = makeDoc("doc-second");
    const thirdResult = store.commitDocument(
      makeInput(secondDoc, [makeChunk(secondDoc.id, 0, "other content")]),
    );
    expect(thirdResult.replaced).toBe(false);
    expect(thirdResult.oldChunks).toEqual([]);
    expect(thirdResult.manifest.counts).toEqual({ documents: 2, chunks: 2 });
    expect(store.getManifest()?.counts).toEqual({ documents: 2, chunks: 2 });
  });

  it("keeps uncommitted writes invisible to a second connection and visible after commit", () => {
    const doc = makeDoc("doc-visible", { title: "Committed Title" });
    const originalChunk = makeChunk(doc.id, 0, "visible baseline");
    store.commitDocument(makeInput(doc, [originalChunk]));

    const readerDb = new Database(dbPath);
    const reader = new EvidenceStore(readerDb);
    try {
      expect(reader.getDocument(doc.id)?.title).toBe("Committed Title");
      expect(reader.getChunks(doc.id)).toHaveLength(1);

      const uncommittedDoc = makeDoc("doc-uncommitted");
      db.exec("BEGIN IMMEDIATE");
      try {
        store.upsertDocument(uncommittedDoc);
        db.prepare("UPDATE documents SET title = ? WHERE id = ?").run("Uncommitted Title", doc.id);
        db.prepare("DELETE FROM chunks WHERE document_id = ?").run(doc.id);

        expect(store.getDocument(doc.id)?.title).toBe("Uncommitted Title");
        expect(store.getDocument(uncommittedDoc.id)).toEqual(uncommittedDoc);
        expect(store.getChunks(doc.id)).toEqual([]);

        expect(reader.getDocument(doc.id)?.title).toBe("Committed Title");
        expect(reader.getDocument(uncommittedDoc.id)).toBeNull();
        expect(reader.getChunks(doc.id)).toEqual([originalChunk]);
        expect(reader.counts().documents).toBe(1);
        expect(reader.counts().chunks).toBe(1);
      } finally {
        db.exec("ROLLBACK");
      }

      expect(reader.getDocument(doc.id)?.title).toBe("Committed Title");
      expect(reader.getDocument(uncommittedDoc.id)).toBeNull();
      expect(reader.getChunks(doc.id)).toEqual([originalChunk]);

      db.exec("BEGIN IMMEDIATE");
      const committedLater = makeDoc("doc-later");
      try {
        store.upsertDocument(committedLater);
        expect(reader.getDocument(committedLater.id)).toBeNull();
        db.exec("COMMIT");
      } finally {
        if (db.inTransaction) db.exec("ROLLBACK");
      }
      expect(reader.getDocument(committedLater.id)).toEqual(committedLater);
    } finally {
      readerDb.close();
    }
  });

  it("fails fast with StorageError on corrupt JSON columns and manifests", () => {
    const doc = makeDoc("doc-corrupt");
    store.upsertDocument(doc);
    db.prepare("UPDATE documents SET metadata_json = ? WHERE id = ?").run("{not json", doc.id);
    expect(() => store.getDocument(doc.id)).toThrow(StorageError);
    expect(() => store.getDocument(doc.id)).toThrow(/Corrupt JSON/);

    db.prepare("UPDATE documents SET metadata_json = ? WHERE id = ?").run("[]", doc.id);
    expect(() => store.getDocument(doc.id)).toThrow(StorageError);

    db.prepare("DELETE FROM index_manifest").run();
    db.prepare("INSERT INTO index_manifest (id, manifest_json, updated_at) VALUES (1, ?, ?)").run(
      "{broken",
      "2026-12-24T00:00:00Z",
    );
    expect(() => store.getManifest()).toThrow(StorageError);

    db.prepare("UPDATE index_manifest SET manifest_json = ? WHERE id = 1").run("{}");
    expect(() => store.getManifest()).toThrow(StorageError);
  });
});

describe("database migrations", () => {
  let workDir: string;

  beforeEach(() => {
    workDir = mkdtempSync(path.join(tmpdir(), "ayaka-rag-migrations-"));
  });

  afterEach(() => {
    rmSync(workDir, { recursive: true, force: true });
  });

  it("migrates a fresh database to SCHEMA_VERSION and is idempotent", () => {
    const dbPath = path.join(workDir, "fresh.sqlite");
    const raw = new Database(dbPath);
    try {
      migrateDatabase(raw);
      expect(raw.pragma("user_version", { simple: true })).toBe(SCHEMA_VERSION);
      const tables = (
        raw.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{
          name: string;
        }>
      ).map((row) => row.name);
      expect(tables).toContain("documents");
      expect(tables).toContain("chunks_fts_word");
      expect(tables).toContain("ingest_jobs");
      migrateDatabase(raw);
      expect(raw.pragma("user_version", { simple: true })).toBe(SCHEMA_VERSION);
    } finally {
      raw.close();
    }
  });

  it("upgrades a legacy v0 database with existing tables idempotently", () => {
    const dbPath = path.join(workDir, "legacy.sqlite");
    const raw = new Database(dbPath);
    try {
      raw.exec(MIGRATIONS[0]?.sql ?? "");
      raw
        .prepare(
          "INSERT INTO documents (id, source_path, source_hash, filename, title, page_count, created_at, metadata_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
        )
        .run(
          "doc-legacy",
          "/tmp/legacy.pdf",
          "hash-legacy",
          "legacy.pdf",
          "Legacy",
          1,
          "2026-12-24T00:00:00Z",
          "{}",
        );
      expect(raw.pragma("user_version", { simple: true })).toBe(0);
    } finally {
      raw.close();
    }
    const opened = openDatabase(dbPath);
    try {
      expect(opened.pragma("user_version", { simple: true })).toBe(SCHEMA_VERSION);
      const store = new EvidenceStore(opened);
      expect(store.getDocument("doc-legacy")?.title).toBe("Legacy");
    } finally {
      opened.close();
    }
  });

  it("upgrades a v1 database to v2 while preserving canonical data", () => {
    const dbPath = path.join(workDir, "v1.sqlite");
    const raw = new Database(dbPath);
    try {
      raw.exec(MIGRATIONS[0]?.sql ?? "");
      raw.pragma("user_version = 1");
      raw
        .prepare(
          "INSERT INTO documents (id, source_path, source_hash, filename, title, page_count, created_at, metadata_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
        )
        .run("doc-v1", "/tmp/v1.pdf", "hash-v1", "v1.pdf", "V1", 1, "2026-12-24T00:00:00Z", "{}");
      expect(
        raw
          .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'ingest_jobs'")
          .get(),
      ).toBeUndefined();
    } finally {
      raw.close();
    }
    const opened = openDatabase(dbPath);
    try {
      expect(opened.pragma("user_version", { simple: true })).toBe(2);
      expect(
        opened
          .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'ingest_jobs'")
          .get(),
      ).toBeDefined();
      const store = new EvidenceStore(opened);
      expect(store.getDocument("doc-v1")?.title).toBe("V1");
    } finally {
      opened.close();
    }
  });

  it("fails fast when the database schema version is newer than supported", () => {
    const dbPath = path.join(workDir, "future.sqlite");
    const raw = new Database(dbPath);
    raw.pragma("user_version = 999");
    raw.close();
    try {
      openDatabase(dbPath);
      throw new Error("expected StorageError");
    } catch (error) {
      expect(error).toBeInstanceOf(StorageError);
      expect((error as StorageError).code).toBe("schema_mismatch");
      expect((error as StorageError).message).toContain("999");
    }
    const verify = new Database(dbPath);
    try {
      expect(verify.pragma("user_version", { simple: true })).toBe(999);
      expect(
        verify
          .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'documents'")
          .get(),
      ).toBeUndefined();
    } finally {
      verify.close();
    }
  });

  it("rolls back failed migrations and rejects invalid migration lists", () => {
    const db = new Database(":memory:");
    try {
      try {
        migrateDatabase(db, [
          { version: 1, sql: "CREATE TABLE ok (id INTEGER)" },
          { version: 2, sql: "CREATE TABLE broken (" },
        ]);
        throw new Error("expected StorageError");
      } catch (error) {
        expect(error).toBeInstanceOf(StorageError);
        expect((error as StorageError).code).toBe("sqlite_error");
      }
      expect(db.pragma("user_version", { simple: true })).toBe(0);
      expect(
        db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'ok'").get(),
      ).toBeUndefined();

      for (const migrations of [
        [],
        [{ version: 2, sql: "CREATE TABLE x (id INTEGER)" }],
        [
          { version: 1, sql: "CREATE TABLE x (id INTEGER)" },
          { version: 3, sql: "CREATE TABLE y (id INTEGER)" },
        ],
      ]) {
        try {
          migrateDatabase(db, migrations);
          throw new Error("expected StorageError");
        } catch (error) {
          expect(error).toBeInstanceOf(StorageError);
          expect((error as StorageError).code).toBe("schema_mismatch");
        }
      }
    } finally {
      db.close();
    }
  });
});

describe("ArtifactStore", () => {
  let workDir: string;

  beforeEach(() => {
    workDir = mkdtempSync(path.join(tmpdir(), "ayaka-rag-artifacts-"));
  });

  afterEach(() => {
    rmSync(workDir, { recursive: true, force: true });
  });

  it("saves sources atomically with sanitized filenames and trailing absolute paths", () => {
    const dataDir = path.join(workDir, "data");
    const artifacts = new ArtifactStore(dataDir);
    expect(artifacts.parseCacheDir).toBe(path.join(path.resolve(dataDir), "cache", "mineru"));

    const bytes = new Uint8Array([1, 2, 3, 4]);
    const saved = artifacts.saveSource("doc-abc", "report.pdf", bytes);
    expect(path.isAbsolute(saved)).toBe(true);
    expect(saved).toBe(
      path.join(path.resolve(dataDir), "artifacts", "sources", "doc-abc", "report.pdf"),
    );
    expect(new Uint8Array(readFileSync(saved))).toEqual(bytes);

    const traversal = artifacts.saveSource("doc-abc", "../../../etc/passwd", new Uint8Array([9]));
    const docDir = path.join(path.resolve(dataDir), "artifacts", "sources", "doc-abc");
    expect(path.dirname(traversal)).toBe(docDir);
    expect(path.basename(traversal)).toBe("passwd");
    expect(readFileSync(traversal)[0]).toBe(9);

    const windowsTraversal = artifacts.saveSource(
      "doc-abc",
      "..\\..\\win.pdf",
      new Uint8Array([7]),
    );
    expect(path.dirname(windowsTraversal)).toBe(docDir);
    expect(path.basename(windowsTraversal)).toBe("win.pdf");

    const emptyName = artifacts.saveSource("doc-abc", "", new Uint8Array([5]));
    expect(emptyName).toBe(path.join(docDir, "source.bin"));
    const dotsName = artifacts.saveSource("doc-abc", "..", new Uint8Array([6]));
    expect(dotsName).toBe(path.join(docDir, "source.bin"));
    expect(readFileSync(dotsName)[0]).toBe(6);

    const escapedDoc = artifacts.saveSource("../doc-escape", "file.txt", new Uint8Array([8]));
    const sourcesDir = path.join(path.resolve(dataDir), "artifacts", "sources");
    expect(path.dirname(path.dirname(escapedDoc))).toBe(sourcesDir);
    expect(path.basename(path.dirname(escapedDoc))).toBe("doc-escape");

    artifacts.saveSource("doc-abc", "report.pdf", new Uint8Array([42]));
    expect(readFileSync(saved)[0]).toBe(42);
    expect(readdirSync(docDir).some((name) => name.endsWith(".tmp"))).toBe(false);
  });

  it("saves image assets under the document asset directory atomically", () => {
    const dataDir = path.join(workDir, "data");
    const artifacts = new ArtifactStore(dataDir);
    artifacts.saveImageAssets("doc-img", [
      { blockId: "b1", name: "figure.png", mimeType: "image/png", data: new Uint8Array([1, 2, 3]) },
      {
        blockId: "b2",
        name: "../nested/fig2.jpg",
        mimeType: "image/jpeg",
        data: new Uint8Array([4, 5]),
      },
      { blockId: "b3", name: "", mimeType: "image/png", data: new Uint8Array([9]) },
    ]);

    const assetDir = path.join(path.resolve(dataDir), "artifacts", "assets", "doc-img");
    expect(readdirSync(assetDir).sort()).toEqual(["fig2.jpg", "figure.png", "source.bin"]);
    expect(new Uint8Array(readFileSync(path.join(assetDir, "figure.png")))).toEqual(
      new Uint8Array([1, 2, 3]),
    );
    expect(new Uint8Array(readFileSync(path.join(assetDir, "fig2.jpg")))).toEqual(
      new Uint8Array([4, 5]),
    );
    expect(new Uint8Array(readFileSync(path.join(assetDir, "source.bin")))).toEqual(
      new Uint8Array([9]),
    );

    artifacts.saveImageAssets("doc-empty", []);
    expect(
      readdirSync(path.join(path.resolve(dataDir), "artifacts", "assets", "doc-empty")),
    ).toEqual([]);
  });
});
