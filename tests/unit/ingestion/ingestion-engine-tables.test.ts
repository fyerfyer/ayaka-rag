import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Block, ParseResult } from "../../../src/adapters.js";
import type { IngestItemReport } from "../../../src/contracts/jobs.js";
import {
  makeBlockId,
  makeChunkId,
  makeTableCellId,
  makeTableId,
  sha256Hex,
} from "../../../src/domain/ids.js";
import type { IngestEvent } from "../../../src/domain/ingest.js";
import { NORMALIZER_VERSION } from "../../../src/domain/versions.js";
import { EmbeddingError, VectorStoreError } from "../../../src/errors.js";
import { getChunkingHash } from "../../../src/indexing/chunking/index.js";
import { LexicalIndex } from "../../../src/indexing/lexical.js";
import type { IngestionEngine } from "../../../src/ingestion/engine.js";
import { RetrievalPipeline } from "../../../src/retrieval/pipeline.js";
import type { EvidenceStore } from "../../../src/storage/evidence/index.js";
import { type Db, LEXICAL_TABLE_NAME } from "../../../src/storage/sqlite.js";
import type { FakeEmbedder } from "../../fakes/fake-embedder.js";
import type { FakeParser } from "../../fakes/fake-parser.js";
import type { FakeVectorStore } from "../../fakes/fake-vector-store.js";
import {
  createIngestionEngineHarness,
  makePage,
  makeTextBlock,
  requireString,
  textResult,
} from "./ingestion-engine-helpers.js";

const harness = createIngestionEngineHarness();
const { writeInput } = harness;

let dataDir: string;
let db: Db;
let store: EvidenceStore;
let parser: FakeParser;
let vectorStore: FakeVectorStore;
let embedder: FakeEmbedder;
let engine: IngestionEngine;

describe("IngestionEngine", () => {
  beforeEach(() => {
    const ctx = harness.setup();
    dataDir = ctx.dataDir;
    db = ctx.db;
    store = ctx.store;
    parser = ctx.parser;
    vectorStore = ctx.vectorStore;
    embedder = ctx.embedder;
    engine = ctx.engine;
  });

  afterEach(() => harness.cleanup());

  it("indexes table blocks without canonical table projections as searchable text fallback", async () => {
    const file = writeInput("fallback-table.pdf", "fallback-table-bytes");
    parser.result = (source) =>
      textResult(source, {
        blocks: (documentId) => [
          {
            id: makeBlockId(documentId, 1, 0),
            documentId,
            pageIndex: 1,
            orderIndex: 0,
            type: "table",
            text: "Fallback table alpha\nSecond row beta",
            sectionPath: ["Appendix"],
            bbox: null,
            level: null,
            metadata: { original_type: "table" },
          },
        ],
      });

    const report = await engine.addDocuments(file);
    expect(report).toMatchObject({ total: 1, ingested: 1, skipped: 0, failed: 0 });
    const documentId = requireString(report.items[0]?.documentId, "documentId");
    expect(report.items[0]).toMatchObject({ status: "ingested", chunkCount: 1 });
    const chunks = store.getChunks(documentId);
    expect(chunks).toHaveLength(1);
    expect(chunks[0]).toMatchObject({
      chunkType: "text",
      text: "Fallback table alpha\nSecond row beta",
      metadata: { tableFallback: true },
    });
    expect(store.getTables(documentId)).toEqual([]);

    const pipeline = new RetrievalPipeline({
      store,
      lexical: new LexicalIndex(db, { stopwords: new Set() }),
      vectorStore,
      embedder,
      embeddingModel: "fake-embed",
      embeddingNormalize: true,
      chunkingHash: getChunkingHash(),
      defaultTopK: 5,
      defaultMaxContextChars: 14_000,
    });
    const result = await pipeline.search("fallback alpha");
    expect(result.hits.length).toBeGreaterThan(0);
    expect(result.hits[0]?.citation.chunkId).toBe(chunks[0]?.id);
  });

  it("stores canonical data for table-only documents without chunks and cleans old vectors", async () => {
    const file = writeInput("tables.pdf", "table-bytes");
    parser.result = (source) =>
      textResult(source, {
        blocks: (documentId) => [
          makeTextBlock(documentId, 1, 0, "old chunk one", ["Old1"]),
          makeTextBlock(documentId, 1, 1, "old chunk two", ["Old2"]),
        ],
      });
    const first = await engine.addDocuments(file);
    const documentId = requireString(first.items[0]?.documentId, "documentId");
    expect(store.counts()).toMatchObject({
      documents: 1,
      chunks: 2,
      pages: 1,
      blocks: 2,
    });
    expect(store.getManifest()?.embedding.dimension).toBe(4);
    vectorStore.resetCalls();
    embedder.resetCalls();

    parser.result = (source) => {
      const page = makePage(source.documentId, 1);
      const block: Block = {
        id: makeBlockId(source.documentId, 1, 0),
        documentId: source.documentId,
        pageIndex: 1,
        orderIndex: 0,
        type: "table",
        text: "A | B\n1 | 2",
        sectionPath: [],
        bbox: [0, 0, 10, 10],
        level: null,
        metadata: {},
      };
      const tableId = makeTableId(source.documentId, 1, 0);
      const table = {
        id: tableId,
        blockId: block.id,
        documentId: source.documentId,
        pageIndex: 1,
        bbox: [0, 0, 10, 10],
        caption: "",
        footnotes: [],
        nRows: 2,
        nCols: 2,
        headerRows: 1,
        headerCols: 1,
        html: "<table><tr><th></th><th></th></tr></table>",
        markdown: "| | |\n|---|---|",
        unit: "",
        scale: 1,
      };
      const cells = [
        {
          id: makeTableCellId(tableId, 0, 0),
          tableId,
          documentId: source.documentId,
          rowIndex: 0,
          colIndex: 0,
          rowSpan: 1,
          colSpan: 1,
          text: "",
          isHeader: true,
          rowHeaderPath: [],
          colHeaderPath: [],
          normalizedText: "",
          numberValue: null,
          unit: "",
          scale: 1,
        },
        {
          id: makeTableCellId(tableId, 0, 1),
          tableId,
          documentId: source.documentId,
          rowIndex: 0,
          colIndex: 1,
          rowSpan: 1,
          colSpan: 1,
          text: "",
          isHeader: true,
          rowHeaderPath: [],
          colHeaderPath: [],
          normalizedText: "",
          numberValue: null,
          unit: "",
          scale: 1,
        },
      ];
      return {
        title: "Table Doc",
        pages: [page],
        blocks: [block],
        tables: [table],
        cells,
        imageAssets: [
          {
            blockId: block.id,
            name: `${block.id}.png`,
            mimeType: "image/png",
            data: new Uint8Array([1, 2, 3]),
          },
        ],
        parserVersion: "fake-parser-1",
        parserFingerprint: "fake-parser-fingerprint",
        normalizerVersion: NORMALIZER_VERSION,
        cacheHit: true,
      } satisfies ParseResult;
    };

    const events: IngestEvent[] = [];
    const second = await engine.addDocuments(file, {
      force: true,
      progress: (event) => events.push(event),
    });
    expect(second).toMatchObject({ total: 1, ingested: 0, skipped: 1, failed: 0 });
    const skippedItem = second.items[0] as IngestItemReport | undefined;
    expect(skippedItem).toMatchObject({
      path: file,
      status: "skipped",
      reason: "no_chunks",
      documentId,
      pageCount: 1,
      blockCount: 1,
      chunkCount: 0,
      cacheHit: true,
    });
    expect(store.counts()).toEqual({
      documents: 1,
      pages: 1,
      blocks: 1,
      tables: 1,
      tableCells: 2,
      chunks: 0,
    });
    const storedTables = store.getTables(documentId);
    expect(storedTables).toHaveLength(1);
    const storedTableId = storedTables[0]?.id;
    if (storedTableId === undefined) throw new Error("expected stored table");
    expect(store.getTableCells(storedTableId)).toHaveLength(2);
    const manifest = store.getManifest();
    expect(manifest?.counts).toEqual({ documents: 1, chunks: 0 });
    expect(manifest?.embedding.dimension).toBe(4);
    expect(vectorStore.calls.ensureCollection).toHaveLength(0);
    expect(vectorStore.calls.upsert).toHaveLength(0);
    const deletedForNoChunks = vectorStore.calls.delete[0] ?? [];
    expect(deletedForNoChunks.map((ref) => ref.chunkId).sort()).toEqual(
      [0, 1].map((index) => makeChunkId(documentId, index)),
    );
    expect(deletedForNoChunks.every((ref) => ref.vectorHash.length === 64)).toBe(true);
    expect(vectorStore.points.size).toBe(0);
    expect(embedder.calls).toHaveLength(0);
    const assetPath = path.join(
      dataDir,
      "artifacts",
      "assets",
      documentId,
      `${makeBlockId(documentId, 1, 0)}.png`,
    );
    expect(existsSync(assetPath)).toBe(true);
    expect([...readFileSync(assetPath)]).toEqual([1, 2, 3]);
    expect(
      events.flatMap((event) =>
        event.type === "file" && event.status === "skipped" ? [event] : [],
      ),
    ).toEqual([{ type: "file", path: file, status: "skipped", documentId }]);
  });

  it("validates embedding responses and aborts cleanly on embed or vector failures", async () => {
    const baselineFile = writeInput("baseline.pdf", "baseline-bytes");
    parser.result = (source) =>
      textResult(source, {
        blocks: (documentId) => [makeTextBlock(documentId, 1, 0, `Baseline ${source.filename}`)],
      });
    const baseline = await engine.addDocuments(baselineFile);
    const baselineVersion = baseline.indexVersion;
    const baselineCounts = store.counts();
    const baselinePoints = vectorStore.points.size;
    const newFile = writeInput("new.pdf", "new-bytes");

    parser.result = (source) =>
      textResult(source, {
        blocks: (documentId) => [
          makeTextBlock(documentId, 1, 0, "new chunk zero", ["N0"]),
          makeTextBlock(documentId, 1, 1, "new chunk one", ["N1"]),
        ],
      });

    const expectUnchanged = (): void => {
      expect(store.counts()).toEqual(baselineCounts);
      expect(store.getManifest()?.indexVersion).toBe(baselineVersion);
      expect(vectorStore.points.size).toBe(baselinePoints);
      expect(store.getDocumentByHash(sha256Hex(readFileSync(newFile)))).toBeNull();
    };

    embedder.error = new EmbeddingError("embedding unavailable", {
      code: "http_error",
      retryable: false,
    });
    await expect(engine.addDocuments(newFile)).rejects.toBeInstanceOf(EmbeddingError);
    expectUnchanged();

    embedder.error = null;
    embedder.response = () => [[1, 0, 0, 0]];
    await expect(engine.addDocuments(newFile)).rejects.toMatchObject({
      name: "EmbeddingError",
      code: "invalid_response",
    });
    expectUnchanged();

    embedder.response = () => [
      [1, 0, 0, 0],
      [1, 0, 0, Number.NaN],
    ];
    await expect(engine.addDocuments(newFile)).rejects.toMatchObject({
      name: "EmbeddingError",
      code: "invalid_response",
    });
    expectUnchanged();

    embedder.response = () => [
      [1, 0, 0, 0],
      [1, 0, 0, 0, 0],
    ];
    await expect(engine.addDocuments(newFile)).rejects.toMatchObject({
      name: "EmbeddingError",
      code: "dimension_mismatch",
    });
    expectUnchanged();

    embedder.response = null;
    vectorStore.upsertError = new VectorStoreError("vector upsert failed", {
      code: "operation_failed",
      retryable: false,
    });
    await expect(engine.addDocuments(newFile)).rejects.toMatchObject({
      name: "VectorStoreError",
      code: "operation_failed",
    });
    expectUnchanged();
    const ftsCount = db.prepare(`SELECT COUNT(*) AS count FROM ${LEXICAL_TABLE_NAME}`).get() as {
      count: number;
    };
    expect(ftsCount.count).toBe(baselineCounts.chunks);
  });

  it("propagates progress callback exceptions", async () => {
    const file = writeInput("progress.pdf", "progress-bytes");
    parser.result = (source) =>
      textResult(source, {
        blocks: (documentId) => [makeTextBlock(documentId, 1, 0, "progress text")],
      });
    const boom = new Error("progress callback failed");
    await expect(
      engine.addDocuments(file, {
        progress: () => {
          throw boom;
        },
      }),
    ).rejects.toBe(boom);
    expect(store.counts().documents).toBe(0);
    expect(parser.parseCalls).toHaveLength(0);

    let progressCalls = 0;
    await expect(
      engine.addDocuments(file, {
        progress: (event) => {
          if (event.type === "progress") {
            progressCalls += 1;
            throw new Error("upsert progress failed");
          }
        },
      }),
    ).rejects.toThrow("upsert progress failed");
    expect(progressCalls).toBe(1);
    expect(store.counts().documents).toBe(0);
    expect(store.getManifest()).toBeNull();
  });
});
