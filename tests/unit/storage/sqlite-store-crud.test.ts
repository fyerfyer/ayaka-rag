import { existsSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { makeBlockId, sha256Hex } from "../../../src/domain/ids.js";
import type { EvidenceStore } from "../../../src/storage/evidence/index.js";
import { SCHEMA_VERSION } from "../../../src/storage/migrations.js";
import type { Db } from "../../../src/storage/sqlite.js";
import {
  createSqliteStoreHarness,
  ftsRows,
  makeBlock,
  makeCell,
  makeChunk,
  makeDoc,
  makeInput,
  makePage,
  makeTable,
} from "./sqlite-store-helpers.js";

const harness = createSqliteStoreHarness();

let dbPath: string;
let db: Db;
let store: EvidenceStore;

describe("openDatabase", () => {
  beforeEach(() => {
    const ctx = harness.setup();
    dbPath = ctx.dbPath;
    db = ctx.db;
    store = ctx.store;
  });

  afterEach(() => harness.cleanup());

  it("creates parent directories, WAL pragmas, and the current schema", () => {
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
      "lexical_projection_rowids",
      "document_digests",
      "projection_state",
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
});
