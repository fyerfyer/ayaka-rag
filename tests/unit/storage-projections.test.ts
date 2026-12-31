import { describe, expect, it } from "vitest";
import { PROJECTION_CONFIG, PROJECTION_VERSION } from "../../src/config/index.js";
import { IndexNotReadyError, StorageError } from "../../src/errors.js";
import { buildVectorRecords } from "../../src/ingestion/document.js";
import {
  type Chunk,
  type Document,
  makeChunkContentHash,
  makeChunkId,
  makeTableCellId,
  makeTableId,
  sha256Hex,
  type Table,
  type TableCell,
} from "../../src/models.js";
import { type CommitDocumentInput, EvidenceStore } from "../../src/storage/evidence-store.js";
import { assertIndexCompatible } from "../../src/storage/index-compat.js";
import { type Db, openDatabase } from "../../src/storage/sqlite.js";

const documentId = "doc-0123456789abcdef";

function doc(): Document {
  return {
    id: documentId,
    version: 1,
    sourcePath: "/tmp/source.pdf",
    sourceHash: sha256Hex("source"),
    filename: "source.pdf",
    title: "Doc",
    pageCount: 1,
    parserVersion: null,
    parserFingerprint: null,
    normalizerVersion: "2",
    createdAt: "2026-12-27T00:00:00Z",
    metadata: {},
    userMetadata: {},
  };
}

function chunk(chunkIndex: number, text: string, overrides: Partial<Chunk> = {}): Chunk {
  return {
    id: makeChunkId(documentId, chunkIndex),
    documentId,
    chunkIndex,
    text,
    embeddingText: text,
    pageStart: 1,
    pageEnd: 1,
    sectionPath: ["S"],
    blockIds: [`b-${chunkIndex}`],
    chunkType: "text",
    contentHash: makeChunkContentHash(text),
    tableId: null,
    cellIds: [],
    rowIndex: null,
    headerPath: [],
    unit: "",
    metadata: {},
    ...overrides,
  };
}

function commitInput(
  chunks: Chunk[],
  overrides: Partial<CommitDocumentInput> = {},
): CommitDocumentInput {
  return {
    document: doc(),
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

function tableFixtures(): { table: Table; cells: TableCell[] } {
  const tableId = makeTableId(documentId, 1, 0);
  const table: Table = {
    id: tableId,
    blockId: "b-table",
    documentId,
    pageIndex: 1,
    bbox: null,
    caption: "Cap",
    footnotes: [],
    nRows: 2,
    nCols: 2,
    headerRows: 1,
    headerCols: 1,
    html: "<table></table>",
    markdown: "",
    unit: "",
    scale: 1,
  };
  const cells: TableCell[] = [
    {
      id: makeTableCellId(tableId, 0, 0),
      tableId,
      documentId,
      rowIndex: 0,
      colIndex: 0,
      rowSpan: 1,
      colSpan: 1,
      text: "A",
      isHeader: true,
      rowHeaderPath: [],
      colHeaderPath: [],
      normalizedText: "",
      numberValue: null,
      unit: "",
      scale: 1,
    },
    {
      id: makeTableCellId(tableId, 1, 1),
      tableId,
      documentId,
      rowIndex: 1,
      colIndex: 1,
      rowSpan: 1,
      colSpan: 1,
      text: "1",
      isHeader: false,
      rowHeaderPath: ["Row"],
      colHeaderPath: ["Col"],
      normalizedText: "",
      numberValue: null,
      unit: "",
      scale: 1,
    },
  ];
  return { table, cells };
}

describe("storage projections, manifest compatibility, and neighbor reads", () => {
  function makeStore(): { db: Db; store: EvidenceStore } {
    const db = openDatabase(":memory:");
    return { db, store: new EvidenceStore(db) };
  }

  it("persists manifest projections", () => {
    const { db, store } = makeStore();
    try {
      const { table, cells } = tableFixtures();
      const result = store.commitDocument(
        commitInput([chunk(0, "alpha")], { tables: [table], cells }),
      );
      expect(result.manifest.projections).toEqual(PROJECTION_CONFIG);
      expect(result.manifest.embedding).toEqual({
        model: "embed-model",
        normalize: true,
        dimension: 4,
        maxInputChars: 12_000,
        queryPrefix: "",
        documentPrefix: "",
      });
      expect(store.getManifest()?.projections).toEqual(PROJECTION_CONFIG);
      const raw = db.prepare("SELECT manifest_json FROM index_manifest WHERE id = 1").get() as {
        manifest_json: string;
      };
      expect(JSON.parse(raw.manifest_json).projections).toEqual(PROJECTION_CONFIG);
      expect(JSON.parse(raw.manifest_json)).not.toHaveProperty("projectionStats");
    } finally {
      db.close();
    }
  });

  it("reads old manifests without projections but rejects them as index_stale", () => {
    const { db, store } = makeStore();
    try {
      store.commitDocument(commitInput([chunk(0, "alpha")]));
      const row = db.prepare("SELECT manifest_json FROM index_manifest WHERE id = 1").get() as {
        manifest_json: string;
      };
      const manifest = JSON.parse(row.manifest_json) as Record<string, unknown>;
      delete manifest.projections;
      db.prepare("UPDATE index_manifest SET manifest_json = ? WHERE id = 1").run(
        JSON.stringify(manifest),
      );
      const legacy = store.getManifest();
      expect(legacy).not.toBeNull();
      expect(legacy).not.toHaveProperty("projections");
      if (legacy === null) throw new Error("expected manifest");
      expect(() =>
        assertIndexCompatible(legacy, {
          embeddingModel: "embed-model",
          embeddingNormalize: true,
          embeddingMaxInputChars: 12_000,
          embeddingQueryPrefix: "",
          embeddingDocumentPrefix: "",
          embeddingDimension: 4,
          chunkingHash: "chunking-hash",
          projectionVersion: PROJECTION_VERSION,
          projections: PROJECTION_CONFIG,
          vectorStore: { name: "qdrant", collection: "ayaka_chunks" },
        }),
      ).toThrow(IndexNotReadyError);

      // A mismatched projection version (including the previous v3) is also stale.
      const wrongVersion = {
        ...manifest,
        projections: {
          ...PROJECTION_CONFIG,
          version: "3",
        },
      };
      db.prepare("UPDATE index_manifest SET manifest_json = ? WHERE id = 1").run(
        JSON.stringify(wrongVersion),
      );
      const stale = store.getManifest();
      if (stale === null) throw new Error("expected manifest");
      expect(() =>
        assertIndexCompatible(stale, {
          embeddingModel: "embed-model",
          embeddingNormalize: true,
          embeddingMaxInputChars: 12_000,
          embeddingQueryPrefix: "",
          embeddingDocumentPrefix: "",
          embeddingDimension: 4,
          chunkingHash: "chunking-hash",
          projectionVersion: PROJECTION_VERSION,
          projections: PROJECTION_CONFIG,
          vectorStore: { name: "qdrant", collection: "ayaka_chunks" },
        }),
      ).toThrow(IndexNotReadyError);

      const wrongConfig = {
        ...PROJECTION_CONFIG,
        table: {
          ...PROJECTION_CONFIG.table,
          schemaMaxChars: PROJECTION_CONFIG.table.schemaMaxChars - 1,
        },
      };
      db.prepare("UPDATE index_manifest SET manifest_json = ? WHERE id = 1").run(
        JSON.stringify({ ...manifest, projections: wrongConfig }),
      );
      const staleConfig = store.getManifest();
      if (staleConfig === null) throw new Error("expected manifest");
      expect(() =>
        assertIndexCompatible(staleConfig, {
          embeddingModel: "embed-model",
          embeddingNormalize: true,
          embeddingMaxInputChars: 12_000,
          embeddingQueryPrefix: "",
          embeddingDocumentPrefix: "",
          embeddingDimension: 4,
          chunkingHash: "chunking-hash",
          projectionVersion: PROJECTION_VERSION,
          projections: PROJECTION_CONFIG,
          vectorStore: { name: "qdrant", collection: "ayaka_chunks" },
        }),
      ).toThrow(IndexNotReadyError);
    } finally {
      db.close();
    }
  });

  it("fails fast with StorageError on corrupt projections or media metadata", () => {
    const { db, store } = makeStore();
    try {
      store.commitDocument(commitInput([chunk(0, "alpha")]));
      const row = db.prepare("SELECT manifest_json FROM index_manifest WHERE id = 1").get() as {
        manifest_json: string;
      };
      const manifest = JSON.parse(row.manifest_json) as Record<string, unknown>;
      manifest.projections = "broken";
      db.prepare("UPDATE index_manifest SET manifest_json = ? WHERE id = 1").run(
        JSON.stringify(manifest),
      );
      expect(() => store.getManifest()).toThrow(StorageError);
      try {
        store.getManifest();
      } catch (error) {
        expect((error as StorageError).code).toBe("schema_mismatch");
      }

      store.replaceChunks(documentId, [
        chunk(0, "alpha", { metadata: { media: [{ figureId: "fig-1" }] } }),
      ]);
      expect(() => store.getChunks(documentId)).toThrow(StorageError);
      try {
        store.getChunk(makeChunkId(documentId, 0));
      } catch (error) {
        expect(error).toBeInstanceOf(StorageError);
        expect((error as StorageError).code).toBe("schema_mismatch");
      }

      const invalidChunks: Chunk[] = [
        chunk(0, "alpha", {
          metadata: { linkedFigureIds: ["fig-1", 2] },
        }),
        chunk(0, "alpha", { metadata: { binding: "unknown_binding" } }),
        chunk(0, "alpha", { metadata: { truncatedBinding: "yes" } }),
        chunk(0, "alpha", {
          metadata: { projection: "table_row", tableId: "t-1" },
        }),
        chunk(0, "alpha", {
          metadata: { projection: "table_cell", tableId: "t-1", rowIndex: 1 },
        }),
        chunk(0, "alpha", {
          metadata: {
            projection: "table_schema",
            tableId: "t-1",
            rowIndex: 1,
          },
        }),
        chunk(0, "alpha", {
          metadata: { projection: "table_row", tableId: "t-1", rowIndex: 1, colIndex: 0 },
        }),
        chunk(0, "alpha", {
          metadata: { projection: "table_row", tableId: "t-1", rowIndex: 1, truncated: "yes" },
        }),
      ];
      for (const invalid of invalidChunks) {
        store.replaceChunks(documentId, [invalid]);
        expect(() => store.getChunks(documentId)).toThrow(StorageError);
        try {
          store.getChunks(documentId);
        } catch (error) {
          expect((error as StorageError).code).toBe("schema_mismatch");
        }
      }
      store.replaceChunks(documentId, [
        chunk(0, "alpha", {
          chunkType: "bogus" as unknown as Chunk["chunkType"],
        }),
      ]);
      expect(() => store.getChunks(documentId)).toThrow(StorageError);
      try {
        store.getChunks(documentId);
      } catch (error) {
        expect((error as StorageError).code).toBe("schema_mismatch");
      }
    } finally {
      db.close();
    }
  });

  it("persists explicit embedding limit/prefixes and validates optional manifest embedding fields", () => {
    const { db, store } = makeStore();
    try {
      const explicit = store.commitDocument(
        commitInput([chunk(0, "alpha")], {
          embedding: {
            model: "embed-model",
            normalize: true,
            dimension: 4,
            maxInputChars: 500,
            queryPrefix: "query: ",
            documentPrefix: "passage: ",
          },
        }),
      );
      expect(explicit.manifest.embedding).toEqual({
        model: "embed-model",
        normalize: true,
        dimension: 4,
        maxInputChars: 500,
        queryPrefix: "query: ",
        documentPrefix: "passage: ",
      });
      expect(store.getManifest()?.embedding).toEqual(explicit.manifest.embedding);

      const row = db.prepare("SELECT manifest_json FROM index_manifest WHERE id = 1").get() as {
        manifest_json: string;
      };
      const manifest = JSON.parse(row.manifest_json) as {
        embedding: Record<string, unknown>;
      };
      delete manifest.embedding.maxInputChars;
      delete manifest.embedding.queryPrefix;
      delete manifest.embedding.documentPrefix;
      const update = (next: unknown): void => {
        db.prepare("UPDATE index_manifest SET manifest_json = ? WHERE id = 1").run(
          JSON.stringify(next),
        );
      };
      update(manifest);
      const legacy = store.getManifest();
      expect(legacy?.embedding).toEqual({
        model: "embed-model",
        normalize: true,
        dimension: 4,
      });

      for (const invalidEmbedding of [
        { ...manifest.embedding, maxInputChars: 0 },
        { ...manifest.embedding, maxInputChars: "500" },
        { ...manifest.embedding, queryPrefix: 1 },
        { ...manifest.embedding, documentPrefix: null },
      ]) {
        update({ ...manifest, embedding: invalidEmbedding });
        expect(() => store.getManifest()).toThrow(StorageError);
        try {
          store.getManifest();
        } catch (error) {
          expect((error as StorageError).code).toBe("schema_mismatch");
        }
      }
    } finally {
      db.close();
    }
  });

  it("reads adjacent chunks and adjacent table_row chunks deterministically", () => {
    const { db, store } = makeStore();
    try {
      const tableId = "t-1";
      const chunks = [
        chunk(0, "zero"),
        chunk(1, "one"),
        chunk(2, "row one", {
          chunkType: "table_row",
          tableId,
          rowIndex: 1,
          cellIds: ["c1"],
          headerPath: ["H"],
        }),
        chunk(3, "row two", {
          chunkType: "table_row",
          tableId,
          rowIndex: 2,
          cellIds: ["c2"],
          headerPath: ["H"],
        }),
        chunk(4, "row three", {
          chunkType: "table_row",
          tableId,
          rowIndex: 3,
          cellIds: ["c3"],
          headerPath: ["H"],
        }),
        chunk(5, "other table row", {
          chunkType: "table_row",
          tableId: "t-2",
          rowIndex: 2,
          cellIds: ["c4"],
          headerPath: ["H"],
        }),
      ];
      store.commitDocument(commitInput(chunks));

      expect(store.getAdjacentChunks(documentId, 1, 1).map((item) => item.chunkIndex)).toEqual([
        0, 2,
      ]);
      expect(store.getAdjacentChunks(documentId, 0, 1).map((item) => item.chunkIndex)).toEqual([1]);
      expect(store.getTableRowChunks(tableId, 2, 1).map((item) => item.rowIndex)).toEqual([1, 3]);
      expect(store.getTableRowChunks(tableId, 1, 1).map((item) => item.rowIndex)).toEqual([2]);
      expect(store.getTableRowChunks("missing", 2, 1)).toEqual([]);
    } finally {
      db.close();
    }
  });

  it("builds vector payloads from actual table chunk fields", () => {
    const tableChunk = chunk(0, "row text", {
      chunkType: "table_row",
      tableId: "t-1",
      rowIndex: 2,
      cellIds: ["cell-a", "cell-b"],
      headerPath: ["Values > FY2024"],
      unit: "",
    });
    const records = buildVectorRecords(documentId, [tableChunk], [[0.1, 0.2, 0.3, 0.4]]);
    expect(records).toHaveLength(1);
    expect(records[0]?.payload).toMatchObject({
      documentId,
      chunkId: tableChunk.id,
      vectorHash: sha256Hex(tableChunk.embeddingText),
      chunkType: "table_row",
      tableId: "t-1",
      rowIndex: 2,
      cellIds: ["cell-a", "cell-b"],
      headerPath: ["Values > FY2024"],
      unit: "",
    });
  });
});
