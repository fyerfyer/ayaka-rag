import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { PROJECTION_CONFIG } from "../../src/config/index.js";
import type { Table, TableCell } from "../../src/contracts/documents.js";
import type { Chunk } from "../../src/domain/chunks.js";
import type { StoredDocument } from "../../src/domain/documents.js";
import {
  makeBlockId,
  makeChunkContentHash,
  makeChunkId,
  makeTableCellId,
  sha256Hex,
} from "../../src/domain/ids.js";
import { IndexNotReadyError } from "../../src/errors.js";
import { materializeRetrievedChunks } from "../../src/retrieval/evidence.js";
import type { FusedHit } from "../../src/retrieval/fusion.js";
import { type CommitDocumentInput, EvidenceStore } from "../../src/storage/evidence/index.js";
import { type Db, openDatabase } from "../../src/storage/sqlite.js";

function makeDoc(id: string, overrides: Partial<StoredDocument> = {}): StoredDocument {
  return {
    id,
    version: 1,
    sourcePath: `/tmp/sources/${id}.pdf`,
    sourceHash: sha256Hex(`source-${id}`),
    filename: `${id}.pdf`,
    title: `Title ${id}`,
    pageCount: 1,
    parserVersion: "mineru-2026",
    parserFingerprint: "fingerprint-1",
    normalizerVersion: "2",
    createdAt: "2026-12-24T00:00:00Z",
    metadata: {},
    userMetadata: {},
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

function makeTable(
  id: string,
  documentId: string,
  pageIndex: number,
  overrides: Partial<Table> = {},
): Table {
  return {
    id,
    blockId: makeBlockId(documentId, pageIndex, 0),
    documentId,
    pageIndex,
    bbox: null,
    caption: `Caption ${id}`,
    footnotes: [],
    nRows: 4,
    nCols: 2,
    headerRows: 1,
    headerCols: 0,
    html: "<table></table>",
    markdown: "",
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
  text: string,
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
    text,
    isHeader: false,
    rowHeaderPath: [],
    colHeaderPath: [],
    normalizedText: "",
    numberValue: null,
    unit: "",
    scale: 1,
    ...overrides,
  };
}

function makeInput(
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
    chunkingHash: "chunking-hash",
    embedding: { model: "embed-model", normalize: true, dimension: 4 },
    vectorStore: { name: "qdrant", collection: "ayaka_chunks" },
    projections: PROJECTION_CONFIG,
    ...overrides,
  };
}

describe("batch storage read APIs", () => {
  let workDir: string;
  let db: Db;
  let store: EvidenceStore;
  let docA1: StoredDocument;
  let docA2: StoredDocument;
  let docB: StoredDocument;
  let docC: StoredDocument;
  let table1: Table;
  let table2: Table;

  beforeEach(() => {
    workDir = mkdtempSync(path.join(tmpdir(), "ayaka-rag-batch-"));
    db = openDatabase(path.join(workDir, "store.sqlite"));
    store = new EvidenceStore(db);

    const sharedPath = "/tmp/sources/shared.pdf";
    docA1 = makeDoc("doc-batch-a1", {
      version: 1,
      sourcePath: sharedPath,
      createdAt: "2026-01-01T00:00:00Z",
    });
    docA2 = makeDoc("doc-batch-a2", {
      version: 2,
      sourcePath: sharedPath,
      createdAt: "2026-01-02T00:00:00Z",
    });
    docB = makeDoc("doc-batch-b", {
      sourcePath: "/tmp/sources/b.pdf",
      createdAt: "2026-01-03T00:00:00Z",
    });
    docC = makeDoc("doc-batch-c", {
      sourcePath: "/tmp/sources/c.pdf",
      createdAt: "2026-01-04T00:00:00Z",
    });

    table1 = makeTable("t-batch-1", docA1.id, 1, { nRows: 5, nCols: 2, headerRows: 1 });
    table2 = makeTable("t-batch-2", docB.id, 1, { nRows: 3, nCols: 2, headerRows: 1 });

    const cells = [
      makeCell(table1.id, docA1.id, 1, 1, "100"),
      makeCell(table1.id, docA1.id, 0, 1, "Values", { isHeader: true }),
      makeCell(table1.id, docA1.id, 0, 0, "Metric", { isHeader: true }),
      makeCell(table1.id, docA1.id, 1, 0, "Revenue", { isHeader: true }),
      makeCell(table1.id, docA1.id, 2, 0, "Cost", { isHeader: true }),
      makeCell(table2.id, docB.id, 0, 1, "Meaning", { isHeader: true }),
      makeCell(table2.id, docB.id, 0, 0, "Code", { isHeader: true }),
      makeCell(table2.id, docB.id, 1, 1, "alpha value"),
    ];

    const chunksA1: Chunk[] = [
      makeChunk(docA1.id, 0, "alpha zero"),
      makeChunk(docA1.id, 1, "alpha one"),
      makeChunk(docA1.id, 2, "alpha two"),
      makeChunk(docA1.id, 3, "alpha three"),
      makeChunk(docA1.id, 4, "alpha four"),
      makeChunk(docA1.id, 101, "table row one", {
        chunkType: "table_row",
        tableId: table1.id,
        rowIndex: 1,
        cellIds: ["c1"],
        headerPath: ["H"],
      }),
      makeChunk(docA1.id, 102, "table row two", {
        chunkType: "table_row",
        tableId: table1.id,
        rowIndex: 2,
        cellIds: ["c2"],
        headerPath: ["H"],
      }),
      makeChunk(docA1.id, 103, "table row two duplicate", {
        chunkType: "table_row",
        tableId: table1.id,
        rowIndex: 2,
        cellIds: ["c2b"],
        headerPath: ["H"],
      }),
      makeChunk(docA1.id, 104, "table row three", {
        chunkType: "table_row",
        tableId: table1.id,
        rowIndex: 3,
        cellIds: ["c3"],
        headerPath: ["H"],
      }),
      makeChunk(docA1.id, 105, "table row four", {
        chunkType: "table_row",
        tableId: table1.id,
        rowIndex: 4,
        cellIds: ["c4"],
        headerPath: ["H"],
      }),
      makeChunk(docA1.id, 106, "table row null row index", {
        chunkType: "table_row",
        tableId: table1.id,
        rowIndex: null,
        cellIds: [],
        headerPath: [],
      }),
    ];
    store.commitDocument(
      makeInput(docA1, chunksA1, {
        tables: [table1],
        cells: cells.filter((cell) => cell.tableId === table1.id),
      }),
    );

    const chunksA2 = [makeChunk(docA2.id, 0, "version two content")];
    store.commitDocument(makeInput(docA2, chunksA2));

    const chunksB: Chunk[] = [
      makeChunk(docB.id, 0, "beta zero"),
      makeChunk(docB.id, 1, "beta one", {
        chunkType: "text",
        tableId: table1.id,
        rowIndex: 2,
      }),
      makeChunk(docB.id, 101, "other table row", {
        chunkType: "table_row",
        tableId: table2.id,
        rowIndex: 2,
        cellIds: ["c2"],
        headerPath: ["H"],
      }),
      makeChunk(docB.id, 102, "other table row adjacent", {
        chunkType: "table_row",
        tableId: table2.id,
        rowIndex: 1,
        cellIds: ["c1"],
        headerPath: ["H"],
      }),
    ];
    store.commitDocument(
      makeInput(docB, chunksB, {
        tables: [table2],
        cells: cells.filter((cell) => cell.tableId === table2.id),
      }),
    );

    store.commitDocument(makeInput(docC, [makeChunk(docC.id, 0, "gamma only")]));
  });

  afterEach(() => {
    if (db.open) db.close();
    rmSync(workDir, { recursive: true, force: true });
  });

  it("loads documents and tables by ids with stable request order and duplicate semantics", () => {
    expect(store.getDocumentsByIds([])).toEqual([]);
    const documents = store.getDocumentsByIds([docB.id, "missing-doc", docA1.id, docB.id]);
    expect(documents.map((document) => document.id)).toEqual([docB.id, docA1.id, docB.id]);
    expect(documents[0]).toEqual(store.getDocument(docB.id));
    expect(documents[1]).toEqual(store.getDocument(docA1.id));
    expect(store.getDocumentsByIds(["missing-doc"])).toEqual([]);

    expect(store.getDocumentsBySourcePaths([])).toEqual([]);
    const sharedPath = docA1.sourcePath;
    const byPaths = store.getDocumentsBySourcePaths([
      docB.sourcePath,
      sharedPath,
      "missing-path",
      docB.sourcePath,
    ]);
    expect(byPaths.map((document) => document.id)).toEqual([docB.id, docA2.id, docA1.id]);
    expect(byPaths.slice(1)).toEqual(store.getDocumentsBySourcePath(sharedPath));

    expect(store.getTablesByIds([])).toEqual([]);
    const tables = store.getTablesByIds([table2.id, "missing-table", table1.id, table2.id]);
    expect(tables.map((table) => table.id)).toEqual([table2.id, table1.id, table2.id]);
    expect(tables[0]).toEqual(store.getTable(table2.id));
    expect(store.getTablesByIds(["missing-table"])).toEqual([]);
  });

  it("loads header-only table cells ordered deterministically", () => {
    expect(store.getTableHeaderCells([])).toEqual([]);
    const headerCells = store.getTableHeaderCells([table2.id, table1.id, table2.id]);
    expect(headerCells.map((cell) => cell.id)).toEqual([
      makeTableCellId(table1.id, 0, 0),
      makeTableCellId(table1.id, 0, 1),
      makeTableCellId(table1.id, 1, 0),
      makeTableCellId(table1.id, 2, 0),
      makeTableCellId(table2.id, 0, 0),
      makeTableCellId(table2.id, 0, 1),
    ]);
    expect(headerCells.every((cell) => cell.isHeader)).toBe(true);
    const expected = [table1, table2]
      .flatMap((table) => store.getTableCells(table.id).filter((cell) => cell.isHeader))
      .sort((left, right) => {
        if (left.tableId !== right.tableId) return left.tableId < right.tableId ? -1 : 1;
        if (left.rowIndex !== right.rowIndex) return left.rowIndex - right.rowIndex;
        if (left.colIndex !== right.colIndex) return left.colIndex - right.colIndex;
        return left.id < right.id ? -1 : left.id > right.id ? 1 : 0;
      });
    expect(headerCells).toEqual(expected);
    expect(store.getTableHeaderCells(["missing-table"])).toEqual([]);
  });

  it("returns chunk refs for documents in request order and chunk order", () => {
    expect(store.getChunkRefsForDocuments([])).toEqual([]);
    const refs = store.getChunkRefsForDocuments([docB.id, "missing-doc", docA1.id, docB.id]);
    const expected = [docB, docA1, docB].flatMap((document) =>
      store.getChunks(document.id).map((chunk) => ({
        documentId: document.id,
        chunkId: chunk.id,
        vectorHash: sha256Hex(chunk.embeddingText),
      })),
    );
    expect(refs).toEqual(expected);
    expect(store.getChunkRefsForDocuments(["missing-doc"])).toEqual([]);
  });

  it("deletes duplicate document ids once and updates manifest and digest state consistently", () => {
    const result = store.deleteDocuments([docB.id, docB.id, "missing-doc"]);
    expect(result.deleted.map((document) => document.id)).toEqual([docB.id]);
    expect(result.vectorRefs).toHaveLength(4);
    expect(result.vectorRefs.every((ref) => ref.documentId === docB.id)).toBe(true);
    expect(store.getDocument(docB.id)).toBeNull();
    expect(store.getDocumentsByIds([docA1.id, docA2.id, docC.id])).toHaveLength(3);
    expect(store.getTablesByIds([table2.id])).toEqual([]);
    const manifest = store.getManifest();
    if (manifest === null) throw new Error("expected manifest");
    expect(manifest.corpusHash).toBe(store.corpusHash());
    expect(manifest.chunkHash).toBe(store.chunkHash());
    expect(manifest.denseTextHash).toBe(store.denseTextHash());
    expect(manifest.counts).toEqual({ documents: 3, chunks: 13 });
    expect(
      (
        db
          .prepare("SELECT COUNT(*) AS count FROM document_digests WHERE document_id = ?")
          .get(docB.id) as { count: number }
      ).count,
    ).toBe(0);
    const state = db
      .prepare("SELECT document_count, chunk_count FROM projection_state WHERE id = 1")
      .get() as { document_count: number; chunk_count: number };
    expect(state).toEqual({ document_count: 3, chunk_count: 13 });
  });

  it("batches adjacent and table-row chunk reads with exact single-request equivalence", () => {
    expect(store.getAdjacentChunksBatch([])).toEqual([]);
    const adjacentRequests = [
      { documentId: docA1.id, chunkIndex: 2, window: 1 },
      { documentId: docA1.id, chunkIndex: 3, window: 2 },
      { documentId: docA1.id, chunkIndex: 2, window: 0 },
      { documentId: docA1.id, chunkIndex: 2, window: -1 },
      { documentId: docB.id, chunkIndex: 0, window: 1 },
      { documentId: "missing-doc", chunkIndex: 0, window: 1 },
      { documentId: docA1.id, chunkIndex: 2, window: 1 },
    ];
    const adjacentResults = store.getAdjacentChunksBatch(adjacentRequests);
    expect(adjacentResults).toHaveLength(adjacentRequests.length);
    for (let index = 0; index < adjacentRequests.length; index += 1) {
      const request = adjacentRequests[index];
      if (request === undefined) continue;
      expect(adjacentResults[index]).toEqual(
        store.getAdjacentChunks(request.documentId, request.chunkIndex, request.window),
      );
    }
    expect(adjacentResults[0]?.map((chunk) => chunk.chunkIndex)).toEqual([1, 3]);
    expect(adjacentResults[1]?.map((chunk) => chunk.chunkIndex)).toEqual([2, 4, 1]);
    expect(adjacentResults[2]).toEqual([]);
    expect(adjacentResults[3]).toEqual([]);
    expect(adjacentResults[5]).toEqual([]);
    expect(adjacentResults[6]).toEqual(adjacentResults[0]);

    expect(store.getTableRowChunksBatch([])).toEqual([]);
    const tableRowRequests = [
      { tableId: table1.id, rowIndex: 2, window: 1 },
      { tableId: table1.id, rowIndex: 1, window: 2 },
      { tableId: table1.id, rowIndex: 2, window: 0 },
      { tableId: table1.id, rowIndex: 2, window: -1 },
      { tableId: table2.id, rowIndex: 2, window: 1 },
      { tableId: "missing-table", rowIndex: 2, window: 1 },
      { tableId: table1.id, rowIndex: 2, window: 1 },
    ];
    const tableRowResults = store.getTableRowChunksBatch(tableRowRequests);
    expect(tableRowResults).toHaveLength(tableRowRequests.length);
    for (let index = 0; index < tableRowRequests.length; index += 1) {
      const request = tableRowRequests[index];
      if (request === undefined) continue;
      expect(tableRowResults[index]).toEqual(
        store.getTableRowChunks(request.tableId, request.rowIndex, request.window),
      );
    }
    expect(tableRowResults[0]?.map((chunk) => chunk.rowIndex)).toEqual([1, 3]);
    expect(tableRowResults[0]?.map((chunk) => chunk.id)).toEqual([
      makeChunkId(docA1.id, 101),
      makeChunkId(docA1.id, 104),
    ]);
    expect(tableRowResults[1]?.map((chunk) => chunk.rowIndex)).toEqual([2, 2, 3]);
    expect(tableRowResults[2]).toEqual([]);
    expect(tableRowResults[3]).toEqual([]);
    expect(tableRowResults[4]?.map((chunk) => chunk.rowIndex)).toEqual([1]);
    expect(tableRowResults[5]).toEqual([]);
    expect(tableRowResults[6]).toEqual(tableRowResults[0]);
  });

  it("materializes retrieved chunks with a shared chunk cache and batched documents", () => {
    const chunkA0 = store.getChunk(makeChunkId(docA1.id, 0));
    const chunkB101 = store.getChunk(makeChunkId(docB.id, 101));
    const chunkC0 = store.getChunk(makeChunkId(docC.id, 0));
    if (chunkA0 === null || chunkB101 === null || chunkC0 === null) {
      throw new Error("expected seeded chunks");
    }
    const fusedHits: FusedHit[] = [
      {
        chunkId: chunkC0.id,
        score: 0.5,
        stageScores: { dense: 0.5 },
        stageRanks: { dense: 1 },
        metadata: {},
      },
      {
        chunkId: chunkA0.id,
        score: 0.4,
        stageScores: { lexical: 0.4 },
        stageRanks: { lexical: 1 },
        metadata: {},
      },
      {
        chunkId: chunkB101.id,
        score: 0.3,
        stageScores: { dense: 0.3 },
        stageRanks: { dense: 2 },
        metadata: {},
      },
    ];
    const documentCache = new Map<string, StoredDocument>();
    const chunkCache = new Map<string, Chunk>([[chunkA0.id, chunkA0]]);
    const retrieved = materializeRetrievedChunks(store, fusedHits, documentCache, chunkCache);
    expect(retrieved.map((chunk) => chunk.chunkId)).toEqual([chunkC0.id, chunkA0.id, chunkB101.id]);
    expect(retrieved.map((chunk) => chunk.rank)).toEqual([1, 2, 3]);
    expect(documentCache.get(docC.id)).toEqual(store.getDocument(docC.id));
    expect(documentCache.get(docA1.id)).toEqual(store.getDocument(docA1.id));
    expect(documentCache.get(docB.id)).toEqual(store.getDocument(docB.id));
    expect(chunkCache.has(chunkC0.id)).toBe(true);
    expect(chunkCache.has(chunkB101.id)).toBe(true);

    const withoutCache = materializeRetrievedChunks(store, fusedHits, new Map());
    expect(withoutCache).toEqual(retrieved);

    expect(() =>
      materializeRetrievedChunks(
        store,
        [
          {
            chunkId: "missing-chunk",
            score: 1,
            stageScores: {},
            stageRanks: {},
            metadata: {},
          },
        ],
        new Map(),
      ),
    ).toThrow(IndexNotReadyError);
    try {
      materializeRetrievedChunks(
        store,
        [
          {
            chunkId: "missing-chunk",
            score: 1,
            stageScores: {},
            stageRanks: {},
            metadata: {},
          },
        ],
        new Map(),
      );
    } catch (error) {
      expect((error as IndexNotReadyError).code).toBe("index_stale");
      expect((error as IndexNotReadyError).message).toContain("Fused chunk missing-chunk");
    }

    const ghostChunk: Chunk = { ...chunkA0, id: "c-ghost", documentId: "doc-ghost" };
    try {
      materializeRetrievedChunks(
        store,
        [
          {
            chunkId: ghostChunk.id,
            score: 1,
            stageScores: {},
            stageRanks: {},
            metadata: {},
          },
        ],
        new Map(),
        new Map([[ghostChunk.id, ghostChunk]]),
      );
      throw new Error("expected stale index error");
    } catch (error) {
      expect(error).toBeInstanceOf(IndexNotReadyError);
      expect((error as IndexNotReadyError).code).toBe("index_stale");
      expect((error as IndexNotReadyError).message).toContain(
        "references missing document doc-ghost",
      );
    }
  });
});
