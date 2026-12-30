import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { PROJECTION_CONFIG } from "../../src/config/index.js";
import { IndexNotReadyError, InvalidArgumentError, StorageError } from "../../src/errors.js";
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
import { ArtifactStore, assignUniqueImageAssetNames } from "../../src/storage/artifacts.js";
import { type CommitDocumentInput, EvidenceStore } from "../../src/storage/evidence-store.js";
import { MIGRATIONS, migrateDatabase, SCHEMA_VERSION } from "../../src/storage/migrations.js";
import { type Db, openDatabase } from "../../src/storage/sqlite.js";

function makeDoc(id: string, overrides: Partial<Document> = {}): Document {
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

  it("persists and round-trips validated document user metadata canonically", () => {
    const doc = makeDoc("doc-usermeta", {
      userMetadata: { tenant: "acme", level: 2, active: true },
    });
    store.upsertDocument(doc);
    expect(store.getDocument(doc.id)).toEqual(doc);
    const row = db.prepare("SELECT user_metadata_json FROM documents WHERE id = ?").get(doc.id) as {
      user_metadata_json: string;
    };
    expect(row.user_metadata_json).toBe('{"active":true,"level":2,"tenant":"acme"}');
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

  it("deletes documents with FK cascade, rebuilds FTS and manifest, and clears manifest when empty", () => {
    const doc1 = makeDoc("doc-del-1");
    const table = makeTable("t-del", doc1.id, makeBlockId(doc1.id, 0, 0), 0);
    const cell = makeCell(table.id, doc1.id, 0, 0);
    const doc1Chunk = makeChunk(doc1.id, 0, "remove me");
    store.commitDocument(
      makeInput(doc1, [doc1Chunk], {
        tables: [table],
        cells: [cell],
      }),
    );
    const doc2 = makeDoc("doc-del-2");
    const doc2Chunk = makeChunk(doc2.id, 0, "keep me");
    store.commitDocument(makeInput(doc2, [doc2Chunk]));
    const manifestBefore = store.getManifest();
    if (manifestBefore === null) throw new Error("expected manifest");

    const result = store.deleteDocuments([doc1.id, "doc-missing"]);
    expect(result.deleted).toEqual([doc1]);
    expect(result.vectorRefs).toEqual([
      {
        documentId: doc1.id,
        chunkId: doc1Chunk.id,
        vectorHash: sha256Hex(doc1Chunk.embeddingText),
      },
    ]);

    expect(store.getDocument(doc1.id)).toBeNull();
    expect(store.getPages(doc1.id)).toEqual([]);
    expect(store.getBlocks(doc1.id)).toEqual([]);
    expect(store.getTables(doc1.id)).toEqual([]);
    expect(store.getAllTableCells()).toEqual([]);
    expect(store.getChunks(doc1.id)).toEqual([]);
    expect(store.getDocument(doc2.id)).toEqual(doc2);
    expect(store.getChunks(doc2.id)).toHaveLength(1);
    expect(store.getDocumentBySourcePath(doc2.sourcePath)).toEqual(doc2);
    expect(store.counts()).toEqual({
      documents: 1,
      pages: 2,
      blocks: 3,
      tables: 0,
      tableCells: 0,
      chunks: 1,
    });
    expect(ftsRows(db).map((row) => row.document_id)).toEqual([doc2.id]);
    const manifestAfter = store.getManifest();
    expect(manifestAfter).not.toBeNull();
    expect(manifestAfter?.counts).toEqual({ documents: 1, chunks: 1 });
    expect(manifestAfter?.indexVersion).not.toBe(manifestBefore.indexVersion);
    expect(manifestAfter?.corpusHash).toBe(store.corpusHash());
    expect(manifestAfter?.chunkHash).toBe(store.chunkHash());
    expect(manifestAfter?.denseTextHash).toBe(store.denseTextHash());

    const last = store.deleteDocuments([doc2.id]);
    expect(last.deleted).toEqual([doc2]);
    expect(last.vectorRefs).toEqual([
      {
        documentId: doc2.id,
        chunkId: doc2Chunk.id,
        vectorHash: sha256Hex(doc2Chunk.embeddingText),
      },
    ]);
    expect(store.getManifest()).toBeNull();
    expect(store.counts().documents).toBe(0);
    expect(store.counts().chunks).toBe(0);
    expect(ftsRows(db)).toEqual([]);
    expect(store.deleteDocuments(["doc-missing"])).toEqual({ deleted: [], vectorRefs: [] });
  });

  it("checks whether chunks match filters without materializing matching chunk ids", () => {
    const doc1 = makeDoc("doc-filter-1", {
      userMetadata: { tenant: "t1", public: true, level: 1 },
    });
    const doc2 = makeDoc("doc-filter-2", {
      userMetadata: { tenant: "t2", public: false, level: 2 },
    });
    const doc3 = makeDoc("doc-filter-3", {
      userMetadata: { tenant: "t1", public: false, level: 3 },
    });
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
    const boolDoc = makeDoc("doc-filter-bool", {
      userMetadata: { tenant: "t4", flag: true, zero: false, one: 1 },
    });
    const numberDoc = makeDoc("doc-filter-number", {
      userMetadata: { tenant: "t5", flag: 1, zero: 0, one: true },
    });
    commitDoc(store, doc1, [c1, c2]);
    commitDoc(store, doc2, [c3, c4]);
    commitDoc(store, doc3, [c5]);
    commitDoc(store, boolDoc, [makeChunk(boolDoc.id, 0, "bool doc")]);
    commitDoc(store, numberDoc, [makeChunk(numberDoc.id, 0, "number doc")]);

    const has = (filters: Parameters<EvidenceStore["hasChunksMatchingFilters"]>[0]): boolean =>
      store.hasChunksMatchingFilters(filters);

    expect(has({})).toBe(true);
    expect(has({ documentIds: [doc1.id] })).toBe(true);
    expect(has({ documentIds: [doc1.id, doc3.id] })).toBe(true);
    expect(has({ documentIds: [doc1.id, doc2.id], pages: [4] })).toBe(true);
    expect(has({ documentIds: [] })).toBe(false);
    expect(has({ documentIds: ["doc-missing"] })).toBe(false);
    expect(has({ pages: [0] })).toBe(true);
    expect(has({ pages: [4] })).toBe(true);
    expect(has({ pages: [6] })).toBe(false);
    expect(has({ pages: [] })).toBe(false);
    expect(has({ chunkTypes: ["table_row"] })).toBe(true);
    expect(has({ chunkTypes: ["image"] })).toBe(true);
    expect(has({ chunkTypes: ["table_row"], documentIds: [doc2.id] })).toBe(false);
    expect(has({ chunkTypes: [] })).toBe(false);
    expect(has({ excludeChunkTypes: ["table_row"] })).toBe(true);
    expect(has({ excludeChunkTypes: ["image", "table_row", "text"] })).toBe(false);
    expect(has({ excludeChunkTypes: [] })).toBe(true);
    expect(has({ documentIds: [doc1.id], pages: [4], chunkTypes: ["table_row"] })).toBe(true);
    expect(has({ documentIds: [doc1.id], excludeChunkTypes: ["table_row"] })).toBe(true);
    expect(has({ documentIds: [doc1.id], pages: [4], chunkTypes: ["image"] })).toBe(false);

    expect(has({ metadata: { tenant: "t1" } })).toBe(true);
    expect(has({ metadata: { tenant: "t1", public: true } })).toBe(true);
    expect(has({ metadata: { tenant: "t1", public: false, level: 3 } })).toBe(true);
    expect(has({ metadata: { tenant: "t3" } })).toBe(false);
    expect(has({ metadata: { tenant: "t1", level: 2 } })).toBe(false);
    expect(has({ metadata: { public: "true" } })).toBe(false);
    expect(has({ documentIds: [doc2.id], metadata: { tenant: "t1" } })).toBe(false);
    expect(has({ pages: [4], metadata: { tenant: "t2" } })).toBe(true);
    expect(() => has({ metadata: {} })).toThrow(InvalidArgumentError);

    expect(has({ metadata: { flag: true } })).toBe(true);
    expect(has({ metadata: { flag: 1 } })).toBe(true);
    expect(store.getDocumentIdsByMetadata({ flag: true })).toEqual([boolDoc.id]);
    expect(store.getDocumentIdsByMetadata({ flag: 1 })).toEqual([numberDoc.id]);
    expect(store.getDocumentIdsByMetadata({ zero: false })).toEqual([boolDoc.id]);
    expect(store.getDocumentIdsByMetadata({ zero: 0 })).toEqual([numberDoc.id]);
    expect(store.getDocumentIdsByMetadata({ one: 1 })).toEqual([boolDoc.id]);
    expect(store.getDocumentIdsByMetadata({ one: true })).toEqual([numberDoc.id]);
    expect(store.getDocumentIdsByMetadata({ flag: "1" })).toEqual([]);
    expect(store.getDocumentIdsByMetadata({ tenant: "t1" })).toEqual([doc1.id, doc3.id].sort());
    expect(store.getDocumentIdsByMetadata({ tenant: "t1", public: false })).toEqual([doc3.id]);
    expect(store.getDocumentIdsByMetadata({ public: true })).toEqual([doc1.id]);
    expect(store.getDocumentIdsByMetadata({ level: 2 })).toEqual([doc2.id]);
    expect(store.getDocumentIdsByMetadata({ tenant: "missing" })).toEqual([]);
    expect(() => store.getDocumentIdsByMetadata({})).toThrow(InvalidArgumentError);
    expect(() =>
      store.getDocumentIdsByMetadata({ nested: { a: 1 } } as unknown as Parameters<
        EvidenceStore["getDocumentIdsByMetadata"]
      >[0]),
    ).toThrow(InvalidArgumentError);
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
      doc_title: "title doc commit doc commit pdf tmp sources doc commit pdf",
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

  it("replaces different documents by replaceDocumentIds in one transaction", () => {
    const oldDoc = makeDoc("doc-old-version", {
      version: 1,
      sourcePath: "/tmp/same-path.pdf",
      sourceHash: sha256Hex("old-content"),
    });
    const oldChunks = [makeChunk(oldDoc.id, 0, "old alpha"), makeChunk(oldDoc.id, 1, "old beta")];
    commitDoc(store, oldDoc, oldChunks);

    const newDoc = makeDoc("doc-new-version", {
      version: 2,
      sourcePath: "/tmp/same-path.pdf",
      sourceHash: sha256Hex("new-content"),
    });
    const newChunk = makeChunk(newDoc.id, 0, "new gamma");
    const result = store.commitDocument({
      ...makeInput(newDoc, [newChunk]),
      replaceDocumentIds: [oldDoc.id],
    });

    expect(result.replaced).toBe(true);
    expect(result.oldChunks).toEqual([]);
    expect(result.replacedOldChunks).toEqual(
      oldChunks.map((chunk) => ({
        documentId: oldDoc.id,
        chunkId: chunk.id,
        vectorHash: sha256Hex(chunk.embeddingText),
      })),
    );
    expect(result.replacedDocumentIds).toEqual([oldDoc.id]);
    expect(result.manifest.counts).toEqual({ documents: 1, chunks: 1 });
    expect(store.getDocument(oldDoc.id)).toBeNull();
    expect(store.getDocument(newDoc.id)).toEqual(newDoc);
    expect(store.getDocumentBySourcePath("/tmp/same-path.pdf")).toEqual(newDoc);
    expect(store.getChunks(oldDoc.id)).toEqual([]);
    expect(store.getChunks(newDoc.id)).toEqual([newChunk]);
    expect(store.counts()).toMatchObject({ documents: 1, chunks: 1 });
    expect(ftsRows(db).map((row) => row.document_id)).toEqual([newDoc.id]);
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
        doc_title: "version two doc replace commit pdf tmp sources doc replace commit pdf",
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

  it("fails fast with StorageError on invalid document versions", () => {
    const doc = makeDoc("doc-bad-version");
    store.upsertDocument(doc);
    for (const invalid of [0, -1, 1.5]) {
      db.prepare("UPDATE documents SET version = ? WHERE id = ?").run(invalid, doc.id);
      expect(() => store.getDocument(doc.id)).toThrow(StorageError);
      try {
        store.getDocument(doc.id);
      } catch (error) {
        expect((error as StorageError).code).toBe("schema_mismatch");
      }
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

    for (const corruptUserMetadata of [
      "{not json",
      "[]",
      '{"nested":{"value":1}}',
      '{"__proto__":"x"}',
      '{"invalid key":"x"}',
      "null",
    ]) {
      db.prepare("UPDATE documents SET user_metadata_json = ? WHERE id = ?").run(
        corruptUserMetadata,
        doc.id,
      );
      expect(() => store.getDocument(doc.id)).toThrow(StorageError);
      try {
        store.getDocument(doc.id);
      } catch (error) {
        expect((error as StorageError).code).toBe("schema_mismatch");
      }
    }
    db.prepare("UPDATE documents SET user_metadata_json = ? WHERE id = ?").run("{}", doc.id);

    db.prepare("DELETE FROM index_manifest").run();
    db.prepare("INSERT INTO index_manifest (id, manifest_json, updated_at) VALUES (1, ?, ?)").run(
      "{broken",
      "2026-12-24T00:00:00Z",
    );
    expect(() => store.getManifest()).toThrow(StorageError);

    db.prepare("UPDATE index_manifest SET manifest_json = ? WHERE id = 1").run("{}");
    expect(() => store.getManifest()).toThrow(StorageError);
  });
  it("lists and replaces all legacy documents sharing one source_path", () => {
    const oldA = makeDoc("doc-legacy-a", {
      version: 1,
      sourcePath: "/tmp/legacy-shared.pdf",
      sourceHash: sha256Hex("legacy-a"),
    });
    const oldB = makeDoc("doc-legacy-b", {
      version: 1,
      sourcePath: "/tmp/legacy-shared.pdf",
      sourceHash: sha256Hex("legacy-b"),
    });
    store.commitDocument(makeInput(oldA, [makeChunk(oldA.id, 0, "legacy a")]));
    store.commitDocument(makeInput(oldB, [makeChunk(oldB.id, 0, "legacy b")]));
    expect(
      store
        .getDocumentsBySourcePath("/tmp/legacy-shared.pdf")
        .map((doc) => doc.id)
        .sort(),
    ).toEqual([oldA.id, oldB.id].sort());

    const newDoc = makeDoc("doc-legacy-new", {
      version: 2,
      sourcePath: "/tmp/legacy-shared.pdf",
      sourceHash: sha256Hex("legacy-new"),
    });
    const result = store.commitDocument({
      ...makeInput(newDoc, [makeChunk(newDoc.id, 0, "legacy new")]),
      replaceDocumentIds: [oldA.id, oldB.id],
    });
    expect(result.replacedDocumentIds).toEqual([oldA.id, oldB.id]);
    expect(result.replacedOldChunks.map((ref) => ref.documentId)).toEqual([oldA.id, oldB.id]);
    expect(store.listDocuments()).toHaveLength(1);
    expect(store.getDocumentBySourcePath("/tmp/legacy-shared.pdf")?.id).toBe(newDoc.id);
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

  it("upgrades a v1 database to the latest schema while preserving canonical data", () => {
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
      expect(opened.pragma("user_version", { simple: true })).toBe(SCHEMA_VERSION);
      expect(
        opened
          .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'ingest_jobs'")
          .get(),
      ).toBeDefined();
      const store = new EvidenceStore(opened);
      expect(store.getDocument("doc-v1")).toMatchObject({
        title: "V1",
        version: 1,
        userMetadata: {},
      });
    } finally {
      opened.close();
    }
  });

  it("upgrades a v2 database to v4 with document version defaulting to 1 and empty user metadata, preserving chunks and manifest", () => {
    const dbPath = path.join(workDir, "v2.sqlite");
    const raw = new Database(dbPath);
    try {
      raw.exec(MIGRATIONS[0]?.sql ?? "");
      raw.exec(MIGRATIONS[1]?.sql ?? "");
      raw.pragma("user_version = 2");
      raw
        .prepare(
          "INSERT INTO documents (id, source_path, source_hash, filename, title, page_count, created_at, metadata_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
        )
        .run("doc-v2", "/tmp/v2.pdf", "hash-v2", "v2.pdf", "V2", 1, "2026-12-24T00:00:00Z", "{}");
      raw
        .prepare(
          `INSERT INTO chunks (
             id, document_id, chunk_index, text, embedding_text, page_start, page_end,
             section_path, block_ids, chunk_type, content_hash, table_id, cell_ids,
             row_index, header_path, unit, metadata_json
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          "c-v2-00000",
          "doc-v2",
          0,
          "v2 chunk",
          "v2 chunk",
          1,
          1,
          "[]",
          "[]",
          "text",
          "chunk-hash",
          null,
          "[]",
          null,
          "[]",
          "",
          "{}",
        );
      raw
        .prepare("INSERT INTO index_manifest (id, manifest_json, updated_at) VALUES (1, ?, ?)")
        .run(
          JSON.stringify({
            manifestVersion: 1,
            indexVersion: "index-v2",
            corpusHash: "corpus",
            chunkHash: "chunk",
            denseTextHash: "dense",
            chunking: { strategy: "section_max", maxChars: 1800, maxEmbeddingChars: 12000 },
            chunkingHash: "chunking",
            embedding: { model: "model", normalize: true, dimension: 4 },
            vectorStore: { name: "qdrant", collection: null },
            lexical: {
              backend: "fts5_word_bm25",
              tokenizer: "porter unicode61",
              k1: 1.2,
              b: 0.75,
            },
            counts: { documents: 1, chunks: 1 },
            builtAt: "2026-12-24T00:00:00Z",
          }),
          "2026-12-24T00:00:00Z",
        );
      expect(
        raw
          .prepare("PRAGMA table_info(documents)")
          .all()
          .some((column) => (column as { name: string }).name === "version"),
      ).toBe(false);
    } finally {
      raw.close();
    }
    const opened = openDatabase(dbPath);
    try {
      expect(opened.pragma("user_version", { simple: true })).toBe(4);
      const columns = opened.prepare("PRAGMA table_info(documents)").all() as Array<{
        name: string;
        notnull: number;
        dflt_value: string | null;
      }>;
      const versionColumn = columns.find((column) => column.name === "version");
      expect(versionColumn).toMatchObject({ notnull: 1 });
      expect(versionColumn?.dflt_value).toBe("1");
      const userMetadataColumn = columns.find((column) => column.name === "user_metadata_json");
      expect(userMetadataColumn).toMatchObject({ notnull: 1 });
      expect(userMetadataColumn?.dflt_value).toBe("'{}'");
      const index = opened
        .prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name = ?")
        .get("idx_documents_source_path");
      expect(index).toBeDefined();
      const store = new EvidenceStore(opened);
      expect(store.getDocument("doc-v2")).toMatchObject({
        title: "V2",
        version: 1,
        userMetadata: {},
      });
      expect(store.getChunks("doc-v2")).toHaveLength(1);
      expect(store.getManifest()?.indexVersion).toBe("index-v2");
    } finally {
      opened.close();
    }
  });

  it("upgrades a v3 database to v4 with default empty user metadata and preserves existing data", () => {
    const dbPath = path.join(workDir, "v3.sqlite");
    const raw = new Database(dbPath);
    try {
      raw.exec(MIGRATIONS[0]?.sql ?? "");
      raw.exec(MIGRATIONS[1]?.sql ?? "");
      raw.exec(MIGRATIONS[2]?.sql ?? "");
      raw.pragma("user_version = 3");
      raw
        .prepare(
          "INSERT INTO documents (id, version, source_path, source_hash, filename, title, page_count, created_at, metadata_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
        )
        .run(
          "doc-v3",
          2,
          "/tmp/v3.pdf",
          "hash-v3",
          "v3.pdf",
          "V3",
          1,
          "2026-12-24T00:00:00Z",
          '{"source":"v3"}',
        );
      expect(
        raw
          .prepare("PRAGMA table_info(documents)")
          .all()
          .some((column) => (column as { name: string }).name === "user_metadata_json"),
      ).toBe(false);
    } finally {
      raw.close();
    }
    const opened = openDatabase(dbPath);
    try {
      expect(opened.pragma("user_version", { simple: true })).toBe(4);
      const store = new EvidenceStore(opened);
      expect(store.getDocument("doc-v3")).toMatchObject({
        id: "doc-v3",
        sourcePath: "/tmp/v3.pdf",
        version: 2,
        title: "V3",
        metadata: { source: "v3" },
        userMetadata: {},
      });
    } finally {
      opened.close();
    }
  });

  it("fails fast when the database schema version is newer than supported", () => {
    const dbPath = path.join(workDir, "future.sqlite");
    const raw = new Database(dbPath);
    raw.pragma("user_version = 5");
    raw.close();
    try {
      openDatabase(dbPath);
      throw new Error("expected StorageError");
    } catch (error) {
      expect(error).toBeInstanceOf(StorageError);
      expect((error as StorageError).code).toBe("schema_mismatch");
      expect((error as StorageError).message).toContain("5");
    }
    const verify = new Database(dbPath);
    try {
      expect(verify.pragma("user_version", { simple: true })).toBe(5);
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

  it("assigns deterministic unique image asset names without overwriting earlier assets", () => {
    const input = [
      { blockId: "b1", name: "a/fig.png", mimeType: "image/png", data: new Uint8Array([1]) },
      { blockId: "b2", name: "b/fig.png", mimeType: "image/png", data: new Uint8Array([2]) },
      { blockId: "b3", name: "c/fig-2.png", mimeType: "image/png", data: new Uint8Array([3]) },
      { blockId: "b4", name: "fig/1.png", mimeType: "image/png", data: new Uint8Array([4]) },
      { blockId: "b5", name: "d/noext", mimeType: "image/png", data: new Uint8Array([5]) },
      { blockId: "b6", name: "e/noext", mimeType: "image/png", data: new Uint8Array([6]) },
      { blockId: "b7", name: "", mimeType: "image/png", data: new Uint8Array([7]) },
      { blockId: "b8", name: "../", mimeType: "image/png", data: new Uint8Array([8]) },
    ];
    const assigned = assignUniqueImageAssetNames(input);
    expect(assigned.map((asset) => asset.name)).toEqual([
      "fig.png",
      "fig-2.png",
      "fig-3.png",
      "1.png",
      "noext",
      "noext-2",
      "source.bin",
      "source-2.bin",
    ]);
    expect(assigned.map((asset) => asset.blockId)).toEqual([
      "b1",
      "b2",
      "b3",
      "b4",
      "b5",
      "b6",
      "b7",
      "b8",
    ]);
    for (let index = 0; index < input.length; index += 1) {
      expect(assigned[index]?.data).toBe(input[index]?.data);
    }
    expect(input.map((asset) => asset.name)).toEqual([
      "a/fig.png",
      "b/fig.png",
      "c/fig-2.png",
      "fig/1.png",
      "d/noext",
      "e/noext",
      "",
      "../",
    ]);
    expect(assignUniqueImageAssetNames(assigned).map((asset) => asset.name)).toEqual(
      assigned.map((asset) => asset.name),
    );
  });

  it("reads image assets safely with extension MIME mapping and rejects unsafe segments", () => {
    const dataDir = path.join(workDir, "data");
    const artifacts = new ArtifactStore(dataDir);
    artifacts.saveImageAssets("doc-read", [
      { blockId: "b1", name: "figure.png", mimeType: "image/png", data: new Uint8Array([1]) },
      { blockId: "b2", name: "photo.jpg", mimeType: "image/jpeg", data: new Uint8Array([2]) },
      { blockId: "b3", name: "photo.jpeg", mimeType: "image/jpeg", data: new Uint8Array([3]) },
      { blockId: "b4", name: "shot.webp", mimeType: "image/webp", data: new Uint8Array([4]) },
      { blockId: "b5", name: "bitmap.bmp", mimeType: "image/bmp", data: new Uint8Array([5]) },
      {
        blockId: "b6",
        name: "blob.bin",
        mimeType: "application/octet-stream",
        data: new Uint8Array([6]),
      },
    ]);

    const png = artifacts.readImageAsset("doc-read", "figure.png");
    expect(png).toMatchObject({ name: "figure.png", mimeType: "image/png" });
    expect(png?.data).toEqual(new Uint8Array([1]));
    expect(artifacts.readImageAsset("doc-read", "photo.jpg")).toMatchObject({
      name: "photo.jpg",
      mimeType: "image/jpeg",
    });
    expect(artifacts.readImageAsset("doc-read", "photo.jpeg")).toMatchObject({
      name: "photo.jpeg",
      mimeType: "image/jpeg",
    });
    expect(artifacts.readImageAsset("doc-read", "shot.webp")).toMatchObject({
      name: "shot.webp",
      mimeType: "image/webp",
    });
    expect(artifacts.readImageAsset("doc-read", "bitmap.bmp")).toMatchObject({
      name: "bitmap.bmp",
      mimeType: "image/bmp",
    });
    expect(artifacts.readImageAsset("doc-read", "blob.bin")).toMatchObject({
      name: "blob.bin",
      mimeType: "application/octet-stream",
    });
    expect(artifacts.readImageAsset("doc-read", "missing.png")).toBeNull();
    expect(artifacts.readImageAsset("doc-missing", "figure.png")).toBeNull();

    for (const [documentId, assetName] of [
      ["../escape", "figure.png"],
      ["doc-read", "../figure.png"],
      ["doc-read", "..\\figure.png"],
      ["doc-read", ".."],
      ["", "figure.png"],
      ["doc-read", ""],
      ["doc-read", "a/b.png"],
      ["doc-read", "bad\u0000.png"],
      ["doc-read\u0001", "figure.png"],
    ] as Array<[string, string]>) {
      expect(() => artifacts.readImageAsset(documentId, assetName)).toThrow(InvalidArgumentError);
    }
  });

  it("removes source and image artifact directories for one document safely", () => {
    const dataDir = path.join(workDir, "data");
    const artifacts = new ArtifactStore(dataDir);
    const resolvedDataDir = path.resolve(dataDir);
    artifacts.saveSource("doc-remove", "source.pdf", new Uint8Array([1]));
    artifacts.saveImageAssets("doc-remove", [
      { blockId: "b1", name: "figure.png", mimeType: "image/png", data: new Uint8Array([2]) },
    ]);
    artifacts.saveSource("doc-keep", "keep.pdf", new Uint8Array([3]));
    artifacts.saveImageAssets("doc-keep", [
      { blockId: "b2", name: "keep.png", mimeType: "image/png", data: new Uint8Array([4]) },
    ]);

    artifacts.removeDocumentArtifacts("doc-remove");
    expect(existsSync(path.join(resolvedDataDir, "artifacts", "sources", "doc-remove"))).toBe(
      false,
    );
    expect(existsSync(path.join(resolvedDataDir, "artifacts", "assets", "doc-remove"))).toBe(false);
    expect(existsSync(path.join(resolvedDataDir, "artifacts", "sources", "doc-keep"))).toBe(true);
    expect(existsSync(path.join(resolvedDataDir, "artifacts", "assets", "doc-keep"))).toBe(true);
    expect(() => artifacts.removeDocumentArtifacts("doc-remove")).not.toThrow();
    for (const invalid of ["../escape", "doc/remove", "", ".."]) {
      expect(() => artifacts.removeDocumentArtifacts(invalid)).toThrow(InvalidArgumentError);
    }
  });

  it("rejects symlink and directory assets when reading image assets", () => {
    const dataDir = path.join(workDir, "data");
    const artifacts = new ArtifactStore(dataDir);
    artifacts.saveImageAssets("doc-safe", [
      { blockId: "b1", name: "ok.png", mimeType: "image/png", data: new Uint8Array([1]) },
    ]);
    const assetDir = path.join(path.resolve(dataDir), "artifacts", "assets", "doc-safe");
    const outside = path.join(workDir, "outside-secret.txt");
    writeFileSync(outside, "secret");
    symlinkSync(outside, path.join(assetDir, "link.png"));
    mkdirSync(path.join(assetDir, "dir.png"));

    expect(artifacts.readImageAsset("doc-safe", "ok.png")?.data).toEqual(new Uint8Array([1]));
    expect(artifacts.readImageAsset("doc-safe", "link.png")).toBeNull();
    expect(artifacts.readImageAsset("doc-safe", "dir.png")).toBeNull();
    expect(artifacts.readImageAsset("doc-safe", "missing.png")).toBeNull();
  });
});
