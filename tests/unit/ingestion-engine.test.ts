import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  EmbeddingError,
  IndexNotReadyError,
  IngestCancelledError,
  IngestLockedError,
  InvalidArgumentError,
  ParserError,
  StorageError,
  VectorStoreError,
} from "../../src/errors.js";
import { getChunkingHash } from "../../src/indexing/chunking.js";
import { LexicalIndex } from "../../src/indexing/lexical.js";
import { IngestionEngine, type IngestionEngineOptions } from "../../src/ingestion/engine.js";
import type { ParseResult, ParserSource } from "../../src/ingestion/parsers/types.js";
import {
  type Block,
  type IngestEvent,
  type IngestItemReport,
  makeBlockId,
  makeChunkId,
  makeDocumentId,
  makeTableCellId,
  makeTableId,
  NORMALIZER_VERSION,
  type Page,
  sha256Hex,
} from "../../src/models.js";
import { loadLanguageResource } from "../../src/resources.js";
import { RetrievalPipeline } from "../../src/retrieval/pipeline.js";
import { ArtifactStore } from "../../src/storage/artifacts.js";
import { EvidenceStore } from "../../src/storage/evidence-store.js";
import { type Db, LEXICAL_TABLE_NAME, openDatabase } from "../../src/storage/sqlite.js";
import { FakeEmbedder } from "../fakes/fake-embedder.js";
import { FakeParser } from "../fakes/fake-parser.js";
import { FakeVectorStore } from "../fakes/fake-vector-store.js";

function requireString(value: string | undefined, label: string): string {
  if (value === undefined) throw new Error(`Expected ${label} to be defined`);
  return value;
}

function makePage(documentId: string, pageIndex: number): Page {
  return { documentId, pageIndex, width: null, height: null };
}

function makeTextBlock(
  documentId: string,
  pageIndex: number,
  orderIndex: number,
  text: string,
  sectionPath: string[] = ["Section"],
): Block {
  return {
    id: makeBlockId(documentId, pageIndex, orderIndex),
    documentId,
    pageIndex,
    orderIndex,
    type: "text",
    text,
    sectionPath,
    bbox: null,
    level: null,
    metadata: {},
  };
}

interface TextResultOptions {
  title?: string;
  pages?: number;
  blocks?: (documentId: string) => Block[];
  cacheHit?: boolean;
  parserVersion?: string;
}

function textResult(source: ParserSource, options: TextResultOptions = {}): ParseResult {
  const pageCount = options.pages ?? 1;
  const pages: Page[] = [];
  for (let pageIndex = 1; pageIndex <= pageCount; pageIndex += 1) {
    pages.push(makePage(source.documentId, pageIndex));
  }
  return {
    title: options.title ?? `Title ${source.filename}`,
    pages,
    blocks: options.blocks?.(source.documentId) ?? [
      makeTextBlock(source.documentId, 1, 0, `Content of ${source.filename}`),
    ],
    tables: [],
    cells: [],
    imageAssets: [],
    parserVersion: options.parserVersion ?? "fake-parser-1",
    parserFingerprint: "fake-parser-fingerprint",
    normalizerVersion: NORMALIZER_VERSION,
    ...(options.cacheHit === undefined ? {} : { cacheHit: options.cacheHit }),
  };
}

describe("IngestionEngine", () => {
  let tempDir: string;
  let dataDir: string;
  let db: Db;
  let store: EvidenceStore;
  let artifacts: ArtifactStore;
  let parser: FakeParser;
  let vectorStore: FakeVectorStore;
  let embedder: FakeEmbedder;
  let engine: IngestionEngine;

  function makeEngine(overrides: Partial<IngestionEngineOptions> = {}): IngestionEngine {
    return new IngestionEngine({
      store,
      artifacts,
      parser,
      embedder,
      vectorStore,
      embeddingModel: "fake-embed",
      embeddingNormalize: true,
      parseConcurrency: 2,
      embedBatchSize: 8,
      upsertBatchSize: 256,
      ...overrides,
    });
  }

  function writeInput(relativePath: string, content = `bytes:${relativePath}`): string {
    const fullPath = path.join(tempDir, "inputs", relativePath);
    mkdirSync(path.dirname(fullPath), { recursive: true });
    writeFileSync(fullPath, content);
    return fullPath;
  }

  beforeEach(() => {
    tempDir = mkdtempSync(path.join(os.tmpdir(), "ayaka-engine-"));
    dataDir = path.join(tempDir, "kb");
    db = openDatabase(path.join(dataDir, "ayaka.sqlite3"));
    store = new EvidenceStore(db);
    artifacts = new ArtifactStore(dataDir);
    parser = new FakeParser();
    vectorStore = new FakeVectorStore();
    embedder = new FakeEmbedder({ dimension: 4 });
    engine = makeEngine();
  });

  afterEach(() => {
    if (db.open) db.close();
    rmSync(tempDir, { recursive: true, force: true });
  });

  it("discovers directories deterministically, skips hidden/unsupported entries, dedupes, and reports failures", async () => {
    const a = writeInput("dir/a.pdf", "alpha-bytes");
    const b = writeInput("dir/b.pdf", "beta-bytes");
    const c = writeInput("dir/sub/c.pdf", "gamma-bytes");
    writeInput("dir/notes.txt", "unsupported-in-dir");
    writeInput("dir/.hidden.pdf", "hidden");
    writeInput("dir/.hidden-dir/secret.pdf", "hidden-dir");
    const explicitUnsupported = writeInput("dir/explicit.txt", "explicit");

    parser.supportedExtensions = [".pdf"];
    parser.result = (source) => {
      const pageCount = source.filename === "c.pdf" ? 2 : 1;
      return textResult(source, {
        title: `Doc ${source.filename}`,
        pages: pageCount,
        blocks: (documentId) => [
          makeTextBlock(documentId, pageCount === 2 ? 2 : 1, 0, `Text for ${source.filename}`, [
            "Body",
          ]),
        ],
      });
    };

    const events: IngestEvent[] = [];
    const report = await engine.addDocuments(
      [path.join(tempDir, "inputs", "dir"), a, explicitUnsupported],
      { progress: (event) => events.push(event) },
    );

    expect(report.total).toBe(4);
    expect(report.ingested).toBe(3);
    expect(report.skipped).toBe(0);
    expect(report.failed).toBe(1);
    expect(report.items.map((item) => item.path)).toEqual([a, b, c, explicitUnsupported]);
    expect(report.items.map((item) => item.status)).toEqual([
      "ingested",
      "ingested",
      "ingested",
      "failed",
    ]);

    const failedItem = report.items[3];
    if (failedItem === undefined) throw new Error("expected failed item");
    expect(failedItem.status).toBe("failed");
    expect(failedItem.error).toEqual({
      stage: "discover",
      code: "unsupported_source",
      message: expect.stringContaining("explicit.txt"),
      retryable: false,
    });
    expect(failedItem.documentId).toBeUndefined();

    for (const item of report.items.slice(0, 3)) {
      expect(item).toMatchObject({
        status: "ingested",
        parserVersion: "fake-parser-1",
        cacheHit: false,
        chunkCount: 1,
      });
      expect(item.documentId).toMatch(/^doc-/);
      expect(item.sourceHash).toBe(sha256Hex(readFileSync(item.path)));
      const documentId = requireString(item.documentId, "documentId");
      const document = store.getDocument(documentId);
      expect(document).not.toBeNull();
      expect(document?.sourcePath).toBe(item.path);
      expect(document?.parserFingerprint).toBeTruthy();
      expect(document?.filename).toBe(path.basename(item.path));
      const artifactPath = path.join(
        dataDir,
        "artifacts",
        "sources",
        documentId,
        path.basename(item.path),
      );
      expect(existsSync(artifactPath)).toBe(true);
      expect(readFileSync(artifactPath, "utf8")).toBe(readFileSync(item.path, "utf8"));
    }
    expect(report.items[2]?.pageCount).toBe(2);
    expect(report.indexVersion).toBe(store.getManifest()?.indexVersion);

    expect(events[0]).toEqual({ type: "discover", total: 4 });
    const started = events.filter(
      (event): event is Extract<IngestEvent, { type: "file"; status: "started" }> =>
        event.type === "file" && event.status === "started",
    );
    expect(started).toHaveLength(3);
    expect(started.every((event) => event.stage === "parse")).toBe(true);
    expect(events.filter((event) => event.type === "file" && event.status === "done")).toHaveLength(
      3,
    );
    expect(
      events.filter((event) => event.type === "file" && event.status === "failed"),
    ).toHaveLength(1);
    expect(events.at(-1)).toMatchObject({
      type: "file",
      status: "failed",
      path: explicitUnsupported,
    });
    const terminal = events.flatMap((event) =>
      event.type === "file" && event.status !== "started" ? [event.path] : [],
    );
    expect(terminal).toEqual([a, b, c, explicitUnsupported]);

    expect(parser.parseCalls).toHaveLength(3);
    expect(parser.parseCalls.map((call) => call.source.path).sort()).toEqual([a, b, c].sort());
    for (const call of parser.parseCalls) {
      expect(call.context?.cacheDir).toBe(artifacts.parseCacheDir);
      expect(call.context?.signal).toBeInstanceOf(AbortSignal);
    }
  });

  it("embeds chunks and upserts in batches with deterministic payloads and progress events", async () => {
    const file = writeInput("five.pdf", "five-bytes");
    parser.result = (source) =>
      textResult(source, {
        pages: 2,
        blocks: (documentId) => [
          makeTextBlock(documentId, 1, 0, "first block", ["S1"]),
          makeTextBlock(documentId, 1, 1, "second block", ["S2"]),
          makeTextBlock(documentId, 1, 2, "third block", ["S3"]),
          makeTextBlock(documentId, 2, 0, "fourth block", ["S4"]),
          makeTextBlock(documentId, 2, 1, "fifth block", ["S5"]),
        ],
      });
    const batchEngine = makeEngine({ upsertBatchSize: 2 });
    const events: IngestEvent[] = [];
    const report = await batchEngine.addDocuments(file, {
      progress: (event) => events.push(event),
    });

    const item = report.items[0];
    if (item === undefined) throw new Error("expected item");
    expect(item).toMatchObject({
      path: file,
      status: "ingested",
      chunkCount: 5,
      pageCount: 2,
      blockCount: 5,
      cacheHit: false,
    });
    const documentId = requireString(item.documentId, "documentId");

    expect(vectorStore.calls.ensureCollection).toEqual([
      { name: "fake_chunks", dimension: 4, distance: "cosine" },
    ]);
    expect(vectorStore.calls.upsert.map((batch) => batch.length)).toEqual([2, 2, 1]);
    expect(embedder.calls).toHaveLength(1);
    expect(embedder.calls[0]?.texts).toHaveLength(5);

    const progress = events.filter(
      (event): event is Extract<IngestEvent, { type: "progress" }> => event.type === "progress",
    );
    expect(progress).toEqual([
      { type: "progress", path: file, stage: "embed", completed: 5, total: 5 },
      { type: "progress", path: file, stage: "upsert", completed: 2, total: 5 },
      { type: "progress", path: file, stage: "upsert", completed: 4, total: 5 },
      { type: "progress", path: file, stage: "upsert", completed: 5, total: 5 },
    ]);

    const record = vectorStore.calls.upsert[0]?.[0];
    expect(record).toMatchObject({
      documentId,
      chunkId: makeChunkId(documentId, 0),
      payload: {
        documentId,
        chunkId: makeChunkId(documentId, 0),
        chunkType: "text",
        pages: [1],
        chunkIndex: 0,
        sectionPath: ["S1"],
        blockIds: [makeBlockId(documentId, 1, 0)],
        tableId: null,
        rowIndex: null,
        cellIds: [],
        headerPath: [],
        unit: "",
      },
    });
    expect(record?.vector).toHaveLength(4);
    expect(vectorStore.calls.upsert[1]?.[1]?.payload.pages).toEqual([2]);

    expect(store.getChunks(documentId)).toHaveLength(5);
    const manifest = store.getManifest();
    expect(manifest?.counts).toEqual({ documents: 1, chunks: 5 });
    expect(manifest?.chunkingHash).toBe(getChunkingHash());
    expect(manifest?.embedding).toEqual({
      model: "fake-embed",
      normalize: true,
      dimension: 4,
      maxInputChars: 12_000,
      queryPrefix: "",
      documentPrefix: "",
    });
    expect(embedder.calls.map((call) => call.kind)).toEqual(["document"]);
  });

  it("skips already-ingested documents, replaces on force, and reports cleanup failures", async () => {
    const file = writeInput("replace.pdf", "replaceable");
    let chunkTexts = ["one", "two", "three"];
    parser.result = (source) =>
      textResult(source, {
        blocks: (documentId) =>
          chunkTexts.map((text, index) => makeTextBlock(documentId, 1, index, text, [`S${index}`])),
      });

    const first = await engine.addDocuments(file);
    const firstItem = first.items[0];
    if (firstItem === undefined) throw new Error("expected item");
    expect(firstItem).toMatchObject({ status: "ingested", chunkCount: 3 });
    const documentId = requireString(firstItem.documentId, "documentId");
    expect(parser.parseCalls).toHaveLength(1);
    expect(embedder.calls).toHaveLength(1);
    expect(vectorStore.points.size).toBe(3);
    const originalVersion = first.indexVersion;

    const events: IngestEvent[] = [];
    const second = await engine.addDocuments(file, {
      progress: (event) => events.push(event),
    });
    expect(second).toMatchObject({ total: 1, ingested: 0, skipped: 1, failed: 0 });
    expect(second.items[0]).toEqual({
      path: file,
      status: "skipped",
      documentId,
      cacheHit: true,
      reason: "already_ingested",
    });
    expect(second.indexVersion).toBe(originalVersion);
    expect(parser.parseCalls).toHaveLength(1);
    expect(embedder.calls).toHaveLength(1);
    expect(store.counts().chunks).toBe(3);
    expect(events.filter((event) => event.type === "file" && event.status === "skipped")).toEqual([
      { type: "file", path: file, status: "skipped", documentId },
    ]);

    chunkTexts = ["one rewritten", "two rewritten"];
    const third = await engine.addDocuments(file, { force: true });
    expect(third.items[0]).toMatchObject({
      status: "ingested",
      chunkCount: 2,
      documentId,
    });
    expect(store.getChunks(documentId).map((chunk) => chunk.text)).toEqual([
      "one rewritten",
      "two rewritten",
    ]);
    expect(store.counts().chunks).toBe(2);
    const deletedAfterForce = vectorStore.calls.delete[0] ?? [];
    expect(deletedAfterForce.map((ref) => ref.chunkId).sort()).toEqual(
      [0, 1, 2].map((index) => makeChunkId(documentId, index)),
    );
    expect(deletedAfterForce.every((ref) => ref.vectorHash.length === 64)).toBe(true);
    expect(vectorStore.points.size).toBe(2);
    expect(store.getManifest()?.counts).toEqual({ documents: 1, chunks: 2 });

    vectorStore.deleteError = new Error("delete failed");
    chunkTexts = ["only one"];
    let cleanupError: unknown;
    try {
      await engine.addDocuments(file, { force: true });
    } catch (error) {
      cleanupError = error;
    }
    expect(cleanupError).toBeInstanceOf(VectorStoreError);
    if (!(cleanupError instanceof VectorStoreError)) throw new Error("expected VectorStoreError");
    expect(cleanupError.code).toBe("cleanup_failed");
    expect(cleanupError.retryable).toBe(false);
    expect(cleanupError.cause).toBe(vectorStore.deleteError);
    expect(store.getChunks(documentId).map((chunk) => chunk.text)).toEqual(["only one"]);
    expect(store.getManifest()?.counts).toEqual({ documents: 1, chunks: 1 });
    const deletedAfterCleanupFailure = vectorStore.calls.delete.at(-1) ?? [];
    expect(deletedAfterCleanupFailure.map((ref) => ref.chunkId).sort()).toEqual(
      [0, 1].map((index) => makeChunkId(documentId, index)),
    );
    expect(deletedAfterCleanupFailure.every((ref) => ref.vectorHash.length === 64)).toBe(true);
    // New content-addressed point committed; failed cleanup leaves the two old points behind.
    expect(vectorStore.points.size).toBe(3);
    const ftsRows = db.prepare(`SELECT COUNT(*) AS count FROM ${LEXICAL_TABLE_NAME}`).get() as {
      count: number;
    };
    expect(ftsRows.count).toBe(1);
  });

  it("re-parses when the parser fingerprint changes", async () => {
    const file = writeInput("fingerprint.pdf", "fingerprint-bytes");
    parser = new FakeParser({ fingerprint: "fingerprint-v1" });
    parser.result = (source) => textResult(source);
    const fpEngine = makeEngine();
    const first = await fpEngine.addDocuments(file);
    expect(first.items[0]?.status).toBe("ingested");
    parser.fingerprintValue = "fingerprint-v2";
    const second = await fpEngine.addDocuments(file);
    expect(second.items[0]).toMatchObject({
      status: "ingested",
      documentId: first.items[0]?.documentId,
      chunkCount: 1,
    });
    expect(parser.parseCalls).toHaveLength(2);
    expect(embedder.calls).toHaveLength(2);
  });

  it("bounds parse concurrency and records per-file ParserError failures while other files succeed", async () => {
    const files = ["a.pdf", "b.pdf", "c.pdf", "d.pdf", "e.pdf"].map((name) => writeInput(name));
    const delays: Record<string, number> = {
      "a.pdf": 35,
      "b.pdf": 5,
      "c.pdf": 25,
      "d.pdf": 5,
      "e.pdf": 10,
    };
    parser.result = async (source) => {
      await new Promise((resolve) => {
        setTimeout(resolve, delays[source.filename] ?? 5);
      });
      if (source.filename === "c.pdf") {
        throw new ParserError("c failed to parse", { code: "parse_failed", retryable: true });
      }
      return textResult(source, {
        blocks: (documentId) => [makeTextBlock(documentId, 1, 0, `Text ${source.filename}`)],
      });
    };
    const concurrentEngine = makeEngine({ parseConcurrency: 2 });
    const events: IngestEvent[] = [];
    const report = await concurrentEngine.addDocuments(files, {
      progress: (event) => events.push(event),
    });

    expect(parser.maxConcurrentParses).toBeLessThanOrEqual(2);
    expect(parser.maxConcurrentParses).toBeGreaterThan(1);
    expect(report.total).toBe(5);
    expect(report.ingested).toBe(4);
    expect(report.skipped).toBe(0);
    expect(report.failed).toBe(1);
    expect(report.items.map((item) => item.path)).toEqual(files);
    expect(report.items.map((item) => item.status)).toEqual([
      "ingested",
      "ingested",
      "failed",
      "ingested",
      "ingested",
    ]);
    expect(report.items[2]).toEqual({
      path: files[2],
      status: "failed",
      error: {
        stage: "parse",
        code: "parse_failed",
        message: "c failed to parse",
        retryable: true,
      },
    });
    const terminal = events.flatMap((event) =>
      event.type === "file" && event.status !== "started" ? [`${event.status}:${event.path}`] : [],
    );
    expect(terminal).toEqual([
      `done:${files[0]}`,
      `done:${files[1]}`,
      `failed:${files[2]}`,
      `done:${files[3]}`,
      `done:${files[4]}`,
    ]);
    expect(store.counts().documents).toBe(4);
    expect(parser.parseCalls).toHaveLength(5);
  });

  it("aborts and propagates non-ParserError parse failures without committing partial batches", async () => {
    const baselineFile = writeInput("baseline.pdf", "baseline-bytes");
    parser.result = (source) =>
      textResult(source, {
        blocks: (documentId) => [makeTextBlock(documentId, 1, 0, `Baseline ${source.filename}`)],
      });
    const baseline = await engine.addDocuments(baselineFile);
    const baselineVersion = baseline.indexVersion;
    const baselineCounts = store.counts();
    const baselinePoints = vectorStore.points.size;

    const firstNew = writeInput("new-a.pdf", "new-a");
    const secondNew = writeInput("new-b.pdf", "new-b");
    parser.result = (source) => {
      if (source.filename === "new-b.pdf") throw new Error("unexpected parse crash");
      return textResult(source, {
        blocks: (documentId) => [makeTextBlock(documentId, 1, 0, `New ${source.filename}`)],
      });
    };

    await expect(engine.addDocuments([firstNew, secondNew])).rejects.toThrow(
      "unexpected parse crash",
    );
    expect(store.counts()).toEqual(baselineCounts);
    expect(store.getManifest()?.indexVersion).toBe(baselineVersion);
    expect(vectorStore.points.size).toBe(baselinePoints);
    expect(store.getDocumentByHash(sha256Hex(readFileSync(firstNew)))).toBeNull();
    expect(store.getDocumentByHash(sha256Hex(readFileSync(secondNew)))).toBeNull();
    expect(store.getDocumentByHash(sha256Hex(readFileSync(baselineFile)))).not.toBeNull();
  });

  it("rejects invalid paths and returns an empty report for an empty input list", async () => {
    await expect(engine.addDocuments("")).rejects.toBeInstanceOf(InvalidArgumentError);
    await expect(engine.addDocuments(["ok.pdf", 42 as unknown as string])).rejects.toBeInstanceOf(
      InvalidArgumentError,
    );
    await expect(engine.addDocuments(null as unknown as string)).rejects.toBeInstanceOf(
      InvalidArgumentError,
    );
    await expect(
      engine.addDocuments(path.join(tempDir, "does-not-exist.pdf")),
    ).rejects.toBeInstanceOf(InvalidArgumentError);

    const events: IngestEvent[] = [];
    const report = await engine.addDocuments([], { progress: (event) => events.push(event) });
    expect(report).toEqual({
      total: 0,
      ingested: 0,
      skipped: 0,
      failed: 0,
      items: [],
      indexVersion: null,
    });
    expect(events).toEqual([{ type: "discover", total: 0 }]);
    expect(parser.parseCalls).toHaveLength(0);
  });

  it("records resolved embedding limit/prefixes in the manifest and rejects later config changes", async () => {
    const file = writeInput("prefix.pdf", "prefix-bytes");
    parser.result = (source) =>
      textResult(source, {
        blocks: (documentId) => [makeTextBlock(documentId, 1, 0, "prefix content")],
      });
    const customEngine = makeEngine({
      embeddingMaxInputChars: 500,
      embeddingQueryPrefix: "query: ",
      embeddingDocumentPrefix: "passage: ",
    });
    const first = await customEngine.addDocuments(file);
    expect(first.items[0]?.status).toBe("ingested");
    expect(store.getManifest()?.embedding).toEqual({
      model: "fake-embed",
      normalize: true,
      dimension: 4,
      maxInputChars: 500,
      queryPrefix: "query: ",
      documentPrefix: "passage: ",
    });
    const lastCall = embedder.calls.at(-1);
    expect(lastCall?.kind).toBe("document");
    expect(lastCall?.texts).toHaveLength(1);
    expect(lastCall?.texts[0]).toContain("prefix content");
    const parseCalls = parser.parseCalls.length;
    const secondFile = writeInput("prefix-other.pdf", "prefix-other-bytes");
    await expect(
      makeEngine({
        embeddingMaxInputChars: 500,
        embeddingQueryPrefix: "other: ",
        embeddingDocumentPrefix: "passage: ",
      }).addDocuments(secondFile),
    ).rejects.toMatchObject({ name: "IndexNotReadyError", code: "index_stale" });
    await expect(
      makeEngine({
        embeddingMaxInputChars: 600,
        embeddingQueryPrefix: "query: ",
        embeddingDocumentPrefix: "passage: ",
      }).addDocuments(secondFile),
    ).rejects.toMatchObject({ name: "IndexNotReadyError", code: "index_stale" });
    expect(parser.parseCalls).toHaveLength(parseCalls);
    await expect(
      makeEngine({
        embeddingMaxInputChars: 500,
        embeddingQueryPrefix: "query: ",
        embeddingDocumentPrefix: "other: ",
      }).addDocuments(secondFile),
    ).rejects.toMatchObject({ name: "IndexNotReadyError", code: "index_stale" });
  });

  it("uses language-aware table labels and chunking hash when configured on the engine", async () => {
    const zh = loadLanguageResource("zh");
    const zhEngine = makeEngine({
      languageResource: zh,
      chunkingHash: getChunkingHash(zh),
    });
    const file = writeInput("zh-table.pdf", "zh-table-bytes");
    parser.result = (source) => {
      const blockId = makeBlockId(source.documentId, 1, 0);
      const tableId = makeTableId(source.documentId, 1, 0);
      return {
        title: "财务摘要",
        pages: [makePage(source.documentId, 1)],
        blocks: [
          {
            id: blockId,
            documentId: source.documentId,
            pageIndex: 1,
            orderIndex: 0,
            type: "table",
            text: "项目 | 金额",
            sectionPath: ["附录"],
            bbox: null,
            level: null,
            metadata: {},
          },
        ],
        tables: [
          {
            id: tableId,
            blockId,
            documentId: source.documentId,
            pageIndex: 1,
            bbox: null,
            caption: "年度数据",
            footnotes: ["单位：元"],
            nRows: 1,
            nCols: 2,
            headerRows: 1,
            headerCols: 1,
            html: "<table></table>",
            markdown: "| 项目 | 金额 |",
            unit: "",
            scale: 1,
          },
        ],
        cells: [],
        imageAssets: [],
        parserVersion: "fake-parser-1",
        parserFingerprint: "fake-parser-fingerprint",
        normalizerVersion: NORMALIZER_VERSION,
      };
    };

    const report = await zhEngine.addDocuments(file);
    expect(report.items[0]).toMatchObject({ status: "ingested", chunkCount: 1 });
    const documentId = requireString(report.items[0]?.documentId, "documentId");
    const chunks = store.getChunks(documentId);
    expect(chunks).toHaveLength(1);
    expect(chunks[0]?.chunkType).toBe("table_schema");
    expect(chunks[0]?.text).toContain("注释: 单位：元");
    expect(chunks[0]?.metadata).toMatchObject({
      projection: "table_schema",
      tableId: makeTableId(documentId, 1, 0),
    });
    expect(store.getManifest()?.chunkingHash).toBe(getChunkingHash(zh));
    expect(store.getManifest()?.chunkingHash).not.toBe(getChunkingHash());
  });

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

  it("fails fast when the existing index manifest is incompatible with engine configuration", async () => {
    const firstFile = writeInput("compatible.pdf", "compatible-bytes");
    parser.result = (source) =>
      textResult(source, {
        blocks: (documentId) => [makeTextBlock(documentId, 1, 0, "compatible content")],
      });
    await engine.addDocuments(firstFile);
    const manifestBefore = store.getManifest();
    const parseCallsBefore = parser.parseCalls.length;
    const secondFile = writeInput("second.pdf", "second-bytes");

    const mismatchedEngines: IngestionEngine[] = [
      makeEngine({ embeddingModel: "other-model" }),
      makeEngine({ embeddingNormalize: false }),
      makeEngine({ embeddingMaxInputChars: 500 }),
      makeEngine({ embeddingQueryPrefix: "query: " }),
      makeEngine({ embeddingDocumentPrefix: "passage: " }),
      makeEngine({ vectorStore: new FakeVectorStore({ collection: "other_collection" }) }),
      makeEngine({ vectorStore: new FakeVectorStore({ name: "other-vector" }) }),
    ];
    for (const candidate of mismatchedEngines) {
      await expect(candidate.addDocuments(secondFile)).rejects.toBeInstanceOf(IndexNotReadyError);
      await expect(candidate.addDocuments(secondFile)).rejects.toMatchObject({
        code: "index_stale",
      });
      expect(store.getManifest()).toEqual(manifestBefore);
      expect(store.counts().documents).toBe(1);
    }
    expect(parser.parseCalls).toHaveLength(parseCallsBefore);
  });

  it("cleans up new vector points and keeps old canonical state when a replacement commit fails", async () => {
    const file = writeInput("atomic-replace.pdf", "atomic-replace-bytes");
    let chunkTexts = ["old alpha", "old beta"];
    parser.result = (source) =>
      textResult(source, {
        blocks: (documentId) =>
          chunkTexts.map((text, index) => makeTextBlock(documentId, 1, index, text, [`S${index}`])),
      });
    const first = await engine.addDocuments(file);
    const documentId = first.items[0]?.documentId;
    if (documentId === undefined) throw new Error("expected document id");
    const oldChunks = store.getChunks(documentId);
    const oldManifest = store.getManifest();

    db.exec(`
      CREATE TRIGGER fail_manifest_update
      BEFORE UPDATE ON index_manifest
      BEGIN
        SELECT RAISE(ABORT, 'commit boom');
      END;
    `);
    chunkTexts = ["new alpha", "new beta"];
    await expect(engine.addDocuments(file, { force: true })).rejects.toBeInstanceOf(StorageError);

    expect(store.getChunks(documentId)).toEqual(oldChunks);
    expect(store.getManifest()).toEqual(oldManifest);
    expect(
      db.prepare(`SELECT COUNT(*) AS count FROM ${LEXICAL_TABLE_NAME}`).get() as {
        count: number;
      },
    ).toEqual({ count: oldChunks.length });
    expect(vectorStore.points.size).toBe(oldChunks.length);
    expect([...vectorStore.points.values()].map((point) => point.vectorHash).sort()).toEqual(
      oldChunks.map((chunk) => sha256Hex(chunk.embeddingText)).sort(),
    );
    db.exec("DROP TRIGGER fail_manifest_update");
  });

  it("cleans up already-upserted batches and keeps old index searchable when a later upsert batch fails", async () => {
    const file = writeInput("partial-batch.pdf", "partial-batch-bytes");
    const chunkTexts = ["old alpha content"];
    parser.result = (source) =>
      textResult(source, {
        blocks: (documentId) =>
          chunkTexts.map((text, index) => makeTextBlock(documentId, 1, index, text, [`S${index}`])),
      });
    const first = await engine.addDocuments(file);
    const documentId = first.items[0]?.documentId;
    if (documentId === undefined) throw new Error("expected document id");
    const oldChunks = store.getChunks(documentId);
    const oldManifest = store.getManifest();
    const oldPoints = [...vectorStore.points.values()].map((point) => ({ ...point }));

    parser.result = (source) =>
      textResult(source, {
        blocks: (documentId) =>
          ["new one", "new two", "new three"].map((text, index) =>
            makeTextBlock(documentId, 1, index, text, [`N${index}`]),
          ),
      });
    vectorStore.resetCalls();
    vectorStore.upsertError = new VectorStoreError("second batch failed", {
      code: "unavailable",
      retryable: true,
    });
    vectorStore.upsertFailOnCall = 2;
    const failingEngine = makeEngine({ upsertBatchSize: 2 });
    await expect(failingEngine.addDocuments(file, { force: true })).rejects.toMatchObject({
      name: "VectorStoreError",
      code: "unavailable",
    });

    expect(store.getChunks(documentId)).toEqual(oldChunks);
    expect(store.getManifest()).toEqual(oldManifest);
    expect(vectorStore.points.size).toBe(oldChunks.length);
    expect([...vectorStore.points.values()].map((point) => point.vectorHash).sort()).toEqual(
      oldPoints.map((point) => point.vectorHash).sort(),
    );
    const deleted = vectorStore.calls.delete.flat();
    expect(deleted).toHaveLength(2);
    expect(deleted.every((ref) => ref.vectorHash.length === 64)).toBe(true);

    vectorStore.upsertError = null;
    vectorStore.upsertFailOnCall = null;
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
    const result = await pipeline.search("old alpha content");
    expect(result.hits.length).toBeGreaterThan(0);
    expect(result.hits[0]?.citation.chunkId).toBe(oldChunks[0]?.id);
  });

  it("uses embeddingText digest for vector identity and cleanup when title/section changes with same text", async () => {
    const file = writeInput("embedding-input.pdf", "embedding-input-bytes");
    parser.result = (source) =>
      textResult(source, {
        title: "OldTitle",
        blocks: (documentId) => [makeTextBlock(documentId, 1, 0, "stable body", ["OldSection"])],
      });
    const first = await engine.addDocuments(file);
    const documentId = first.items[0]?.documentId;
    if (documentId === undefined) throw new Error("expected document id");
    const oldChunk = store.getChunks(documentId)[0];
    if (oldChunk === undefined) throw new Error("expected old chunk");
    const oldVectorHash = sha256Hex(oldChunk.embeddingText);

    parser.result = (source) =>
      textResult(source, {
        title: "NewTitle",
        blocks: (documentId) => [makeTextBlock(documentId, 1, 0, "stable body", ["NewSection"])],
      });
    db.exec(`
      CREATE TRIGGER fail_manifest_update
      BEFORE UPDATE ON index_manifest
      BEGIN
        SELECT RAISE(ABORT, 'title switch commit boom');
      END;
    `);
    await expect(engine.addDocuments(file, { force: true })).rejects.toBeInstanceOf(StorageError);
    expect(store.getChunks(documentId)).toEqual([oldChunk]);
    expect(store.getDocument(documentId)?.title).toBe("OldTitle");
    expect(vectorStore.points.size).toBe(1);
    expect([...vectorStore.points.values()][0]?.vectorHash).toBe(oldVectorHash);
    db.exec("DROP TRIGGER fail_manifest_update");

    const replaced = await engine.addDocuments(file, { force: true });
    expect(replaced.ingested).toBe(1);
    const newChunk = store.getChunks(documentId)[0];
    if (newChunk === undefined) throw new Error("expected new chunk");
    const newVectorHash = sha256Hex(newChunk.embeddingText);
    expect(newVectorHash).not.toBe(oldVectorHash);
    expect(newChunk.contentHash).toBe(oldChunk.contentHash);
    expect([...vectorStore.points.values()].map((point) => point.vectorHash)).toEqual([
      newVectorHash,
    ]);
    expect(vectorStore.calls.delete.at(-1)).toEqual([
      { documentId, chunkId: oldChunk.id, vectorHash: oldVectorHash },
    ]);
  });
  it("streams embed and upsert batches with interleaved timeline and progress events", async () => {
    const file = writeInput("seventeen.pdf", "seventeen-bytes");
    parser.result = (source) =>
      textResult(source, {
        blocks: (documentId) =>
          Array.from({ length: 17 }, (_, index) =>
            makeTextBlock(documentId, 1, index, `batch text ${index}`, [`S${index}`]),
          ),
      });
    const timeline: string[] = [];
    const baseStore = new FakeVectorStore();
    class TimelineStore extends FakeVectorStore {
      override async ensureCollection(spec: Parameters<FakeVectorStore["ensureCollection"]>[0]) {
        timeline.push("ensure");
        return await super.ensureCollection(spec);
      }
      override async upsert(records: Parameters<FakeVectorStore["upsert"]>[0]) {
        timeline.push(`upsert:${records.length}`);
        return await super.upsert(records);
      }
    }
    const storeWithTimeline = new TimelineStore();
    const embedderWithTimeline = {
      embedDocuments: async (texts: string[], options?: { signal?: AbortSignal }) => {
        timeline.push(`embed:${texts.length}`);
        expect(options?.signal).toBeInstanceOf(AbortSignal);
        return await embedder.embedDocuments(texts, options);
      },
    };
    const batchEngine = makeEngine({
      embedBatchSize: 4,
      upsertBatchSize: 3,
      embedder: embedderWithTimeline,
      vectorStore: storeWithTimeline,
    });
    const events: IngestEvent[] = [];
    const report = await batchEngine.addDocuments(file, {
      progress: (event) => events.push(event),
    });
    expect(report).toMatchObject({ total: 1, ingested: 1, skipped: 0, failed: 0 });
    expect(report.items[0]?.chunkCount).toBe(17);

    const embedCalls = timeline.filter((entry) => entry.startsWith("embed:"));
    const upsertCalls = timeline.filter((entry) => entry.startsWith("upsert:"));
    expect(embedCalls).toEqual(["embed:4", "embed:4", "embed:4", "embed:4", "embed:1"]);
    expect(upsertCalls).toEqual([
      "upsert:3",
      "upsert:3",
      "upsert:3",
      "upsert:3",
      "upsert:3",
      "upsert:2",
    ]);
    expect(timeline.filter((entry) => entry === "ensure")).toHaveLength(1);
    const firstUpsert = timeline.indexOf("upsert:3");
    const lastEmbed = timeline.lastIndexOf("embed:1");
    expect(firstUpsert).toBeLessThan(lastEmbed);
    expect(timeline.indexOf("ensure")).toBeLessThan(firstUpsert);

    const progress = events.filter(
      (event): event is Extract<IngestEvent, { type: "progress" }> => event.type === "progress",
    );
    expect(
      progress.filter((event) => event.stage === "embed").map((event) => event.completed),
    ).toEqual([4, 8, 12, 16, 17]);
    expect(
      progress.filter((event) => event.stage === "upsert").map((event) => event.completed),
    ).toEqual([3, 6, 9, 12, 15, 17]);
    expect(progress[0]?.stage).toBe("embed");
    expect(store.getChunks(report.items[0]?.documentId ?? "")).toHaveLength(17);
    expect(baseStore.points.size).toBe(0);
  });

  it("rejects cross-batch embedding dimension mismatches before committing", async () => {
    const file = writeInput("dimension.pdf", "dimension-bytes");
    parser.result = (source) =>
      textResult(source, {
        blocks: (documentId) => [
          makeTextBlock(documentId, 1, 0, "first chunk", ["S0"]),
          makeTextBlock(documentId, 1, 1, "second chunk", ["S1"]),
        ],
      });
    let call = 0;
    const mismatchedEmbedder = {
      embedDocuments: async () => {
        call += 1;
        return call === 1 ? [[1, 0, 0, 0]] : [[1, 0, 0, 0, 0]];
      },
    };
    const dimensionEngine = makeEngine({ embedBatchSize: 1, embedder: mismatchedEmbedder });
    await expect(dimensionEngine.addDocuments(file)).rejects.toMatchObject({
      name: "EmbeddingError",
      code: "dimension_mismatch",
    });
    expect(store.counts().documents).toBe(0);
    expect(vectorStore.points.size).toBe(0);
  });

  it("processes documents in waves so later parse starts only after the previous wave commits", async () => {
    const files = ["a.pdf", "b.pdf", "c.pdf"].map((name) => writeInput(name));
    const timeline: string[] = [];
    parser.result = async (source) => {
      timeline.push(`parse:${source.filename}`);
      await new Promise((resolve) => setTimeout(resolve, 5));
      return textResult(source, {
        blocks: (documentId) => [makeTextBlock(documentId, 1, 0, `content ${source.filename}`)],
      });
    };
    const trackingEmbedder = {
      embedDocuments: async (texts: string[], options?: { signal?: AbortSignal }) => {
        timeline.push(`embed:${texts.join(",")}`);
        return await embedder.embedDocuments(texts, options);
      },
    };
    const originalCommit = store.commitDocument.bind(store);
    store.commitDocument = (input) => {
      timeline.push(`commit:${input.document.filename}`);
      return originalCommit(input);
    };
    const waveEngine = makeEngine({ parseConcurrency: 2, embedder: trackingEmbedder });
    const report = await waveEngine.addDocuments(files);
    expect(report.ingested).toBe(3);
    const parseA = timeline.indexOf("parse:a.pdf");
    const parseB = timeline.indexOf("parse:b.pdf");
    const parseC = timeline.indexOf("parse:c.pdf");
    const embedA = timeline.findIndex((entry) => entry.includes("content a.pdf"));
    const commitA = timeline.indexOf("commit:a.pdf");
    const commitB = timeline.indexOf("commit:b.pdf");
    expect(commitA).toBeGreaterThan(embedA);
    expect(commitB).toBeGreaterThan(commitA);
    expect(parseC).toBeGreaterThan(commitB);
    expect(parseA).toBeLessThan(embedA);
    expect(parseB).toBeLessThan(embedA);
  });

  it("keeps committed waves when a later wave crashes on a non-ParserError parse failure", async () => {
    const first = writeInput("wave1-a.pdf");
    const second = writeInput("wave1-b.pdf");
    const third = writeInput("wave2-c.pdf");
    parser.result = (source) => {
      if (source.filename === "wave2-c.pdf") throw new Error("wave two crash");
      return textResult(source, {
        blocks: (documentId) => [makeTextBlock(documentId, 1, 0, `content ${source.filename}`)],
      });
    };
    const waveEngine = makeEngine({ parseConcurrency: 2 });
    await expect(waveEngine.addDocuments([first, second, third])).rejects.toThrow("wave two crash");
    expect(store.counts().documents).toBe(2);
    expect(store.getDocumentByHash(sha256Hex(readFileSync(first)))).not.toBeNull();
    expect(store.getDocumentByHash(sha256Hex(readFileSync(second)))).not.toBeNull();
    expect(store.getDocumentByHash(sha256Hex(readFileSync(third)))).toBeNull();
  });

  it("cancels mid-document via AbortSignal, cleans up upserted points, and releases the lock", async () => {
    const file = writeInput("cancel.pdf", "cancel-bytes");
    parser.result = (source) =>
      textResult(source, {
        blocks: (documentId) => [
          makeTextBlock(documentId, 1, 0, "first cancel chunk", ["S0"]),
          makeTextBlock(documentId, 1, 1, "second cancel chunk", ["S1"]),
        ],
      });
    const controller = new AbortController();
    const cancelEngine = makeEngine({ embedBatchSize: 1, upsertBatchSize: 1 });
    const error = await (async () => {
      try {
        await cancelEngine.addDocuments(file, {
          signal: controller.signal,
          progress: (event) => {
            if (event.type === "progress" && event.stage === "upsert") {
              controller.abort("stop after first upsert");
            }
          },
        });
      } catch (caught) {
        return caught;
      }
      throw new Error("expected cancellation");
    })();
    expect(error).toBeInstanceOf(IngestCancelledError);
    expect((error as IngestCancelledError).code).toBe("cancelled");
    expect((error as IngestCancelledError).cause).toBe("stop after first upsert");
    expect(embedder.calls).toHaveLength(1);
    expect(vectorStore.points.size).toBe(0);
    expect(vectorStore.calls.delete).toHaveLength(1);
    expect(store.counts().documents).toBe(0);
    expect(store.getManifest()).toBeNull();
    const recovered = await makeEngine().addDocuments(file);
    expect(recovered.ingested).toBe(1);
  });

  it("maps external abort during parsing to IngestCancelledError instead of a failed item", async () => {
    const file = writeInput("parser-abort.pdf", "parser-abort-bytes");
    let markEntered: () => void = () => {};
    const entered = new Promise<void>((resolve) => {
      markEntered = resolve;
    });
    parser.result = (_source, context) => {
      markEntered();
      return new Promise<ParseResult>((_resolve, reject) => {
        const signal = context?.signal;
        if (signal?.aborted) {
          reject(new ParserError("aborted", { code: "aborted", retryable: false }));
          return;
        }
        signal?.addEventListener(
          "abort",
          () => {
            reject(
              new ParserError("aborted", {
                code: "aborted",
                retryable: false,
                cause: signal.reason,
              }),
            );
          },
          { once: true },
        );
      });
    };
    const controller = new AbortController();
    const pending = makeEngine().addDocuments(file, { signal: controller.signal });
    await entered;
    controller.abort("user cancel");
    await expect(pending).rejects.toBeInstanceOf(IngestCancelledError);
    expect(store.counts().documents).toBe(0);
    expect(vectorStore.points.size).toBe(0);

    const alreadyAborted = new AbortController();
    alreadyAborted.abort("already");
    parser.result = (source) => textResult(source);
    await expect(
      makeEngine().addDocuments(file, { signal: alreadyAborted.signal }),
    ).rejects.toBeInstanceOf(IngestCancelledError);
  });

  it("rejects concurrent writers for the same dataDir with IngestLockedError", async () => {
    const file = writeInput("locked.pdf", "locked-bytes");
    let releaseGate: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      releaseGate = resolve;
    });
    let entered: () => void = () => {};
    const enteredPromise = new Promise<void>((resolve) => {
      entered = resolve;
    });
    parser.result = async (source) => {
      entered();
      await gate;
      return textResult(source);
    };
    const engineA = makeEngine();
    const engineB = makeEngine();
    const first = engineA.addDocuments(file);
    await enteredPromise;
    const locked = await (async () => {
      try {
        await engineB.addDocuments(file);
      } catch (caught) {
        return caught;
      }
      throw new Error("expected lock conflict");
    })();
    expect(locked).toBeInstanceOf(IngestLockedError);
    expect((locked as IngestLockedError).code).toBe("ingest_locked");
    releaseGate();
    const report = await first;
    expect(report.ingested).toBe(1);
    const second = await engineB.addDocuments(file, { force: true });
    expect(second.ingested).toBe(1);
  });

  it("validates addDocuments options including AbortSignal shape", async () => {
    const file = writeInput("options.pdf", "options-bytes");
    parser.result = (source) => textResult(source);
    await expect(
      makeEngine().addDocuments(file, { signal: "not-a-signal" as unknown as AbortSignal }),
    ).rejects.toBeInstanceOf(InvalidArgumentError);
    await expect(
      makeEngine().addDocuments(file, { progress: "nope" as unknown as () => void }),
    ).rejects.toBeInstanceOf(InvalidArgumentError);
    await expect(
      makeEngine().addDocuments(file, { force: "yes" as unknown as boolean }),
    ).rejects.toBeInstanceOf(InvalidArgumentError);
  });

  it("keeps the old version intact and cleans new vector points when a replacement commit fails", async () => {
    const file = writeInput("version-fail.pdf", "version-v1-bytes");
    parser.result = (source) =>
      textResult(source, {
        blocks: (documentId) => [makeTextBlock(documentId, 1, 0, "old apples content", ["Old"])],
      });
    const first = await engine.addDocuments(file);
    const oldId = first.items[0]?.documentId;
    if (oldId === undefined) throw new Error("expected old document id");
    const oldDoc = store.getDocument(oldId);
    const oldChunks = store.getChunks(oldId);
    const oldManifest = store.getManifest();
    const oldPoints = [...vectorStore.points.values()].map((point) => ({ ...point }));

    writeFileSync(file, "version-v2-bytes");
    parser.result = (source) =>
      textResult(source, {
        blocks: (documentId) => [makeTextBlock(documentId, 1, 0, "new bananas content", ["New"])],
      });
    db.exec(`
      CREATE TRIGGER fail_manifest_update
      BEFORE UPDATE ON index_manifest
      BEGIN
        SELECT RAISE(ABORT, 'replacement commit boom');
      END;
    `);
    await expect(engine.addDocuments(file)).rejects.toBeInstanceOf(StorageError);

    expect(store.getDocument(oldId)).toEqual(oldDoc);
    expect(store.getChunks(oldId)).toEqual(oldChunks);
    expect(store.getManifest()).toEqual(oldManifest);
    expect(vectorStore.points.size).toBe(oldChunks.length);
    expect([...vectorStore.points.values()].map((point) => point.vectorHash).sort()).toEqual(
      oldPoints.map((point) => point.vectorHash).sort(),
    );
    expect(store.getDocumentBySourcePath(file)?.id).toBe(oldId);
    const failedNewId = makeDocumentId(sha256Hex(readFileSync(file)));
    expect(failedNewId).not.toBe(oldId);
    expect(existsSync(path.join(artifacts.dataDir, "artifacts", "sources", failedNewId))).toBe(
      false,
    );
    expect(existsSync(path.join(artifacts.dataDir, "artifacts", "assets", failedNewId))).toBe(
      false,
    );
    expect(existsSync(path.join(artifacts.dataDir, "artifacts", "sources", oldId))).toBe(true);
    db.exec("DROP TRIGGER fail_manifest_update");

    const retried = await engine.addDocuments(file);
    const newId = retried.items[0]?.documentId;
    if (newId === undefined) throw new Error("expected new document id");
    expect(newId).not.toBe(oldId);
    expect(store.getDocument(oldId)).toBeNull();
    expect(store.getDocument(newId)).toMatchObject({ version: 2, sourcePath: file });
    expect(store.getDocumentBySourcePath(file)?.id).toBe(newId);
  });

  it("surfaces old-version vector cleanup failures after a replacement commit", async () => {
    const file = writeInput("version-vector-fail.pdf", "vector-v1-bytes");
    parser.result = (source) =>
      textResult(source, {
        blocks: (documentId) => [makeTextBlock(documentId, 1, 0, "old vector content")],
      });
    const first = await engine.addDocuments(file);
    const oldId = first.items[0]?.documentId;
    if (oldId === undefined) throw new Error("expected old document id");
    const oldChunkCount = store.getChunks(oldId).length;

    writeFileSync(file, "vector-v2-bytes");
    parser.result = (source) =>
      textResult(source, {
        blocks: (documentId) => [makeTextBlock(documentId, 1, 0, "new vector content")],
      });
    const cause = new VectorStoreError("delete old failed", {
      code: "operation_failed",
      retryable: false,
    });
    vectorStore.deleteError = cause;
    const error = await engine.addDocuments(file).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(VectorStoreError);
    expect((error as VectorStoreError).code).toBe("cleanup_failed");
    expect((error as VectorStoreError).retryable).toBe(false);
    expect((error as VectorStoreError).cause).toBe(cause);

    expect(store.getDocument(oldId)).toBeNull();
    const newDoc = store.getDocumentBySourcePath(file);
    expect(newDoc?.id).not.toBe(oldId);
    expect(newDoc?.version).toBe(2);
    expect(store.getChunks(newDoc?.id ?? "")).toHaveLength(1);
    expect(vectorStore.points.size).toBe(oldChunkCount + 1);
  });

  it("surfaces artifact cleanup failures explicitly after a replacement commit", async () => {
    const file = writeInput("artifact-fail.pdf", "artifact-v1-bytes");
    parser.result = (source) =>
      textResult(source, {
        blocks: (documentId) => [makeTextBlock(documentId, 1, 0, "old artifact content")],
      });
    const first = await engine.addDocuments(file);
    const oldId = first.items[0]?.documentId;
    if (oldId === undefined) throw new Error("expected old document id");

    writeFileSync(file, "artifact-v2-bytes");
    parser.result = (source) =>
      textResult(source, {
        blocks: (documentId) => [makeTextBlock(documentId, 1, 0, "new artifact content")],
      });
    const originalRemove = artifacts.removeDocumentArtifacts.bind(artifacts);
    let failedId: string | null = null;
    artifacts.removeDocumentArtifacts = (documentId: string): void => {
      failedId = documentId;
      throw new StorageError("artifact cleanup failed", { code: "artifact_error" });
    };
    const error = await engine.addDocuments(file).catch((caught: unknown) => caught);
    artifacts.removeDocumentArtifacts = originalRemove;

    expect(error).toBeInstanceOf(StorageError);
    expect((error as StorageError).code).toBe("artifact_error");
    expect(failedId).toBe(oldId);
    const newDoc = store.getDocumentBySourcePath(file);
    expect(newDoc?.id).not.toBe(oldId);
    expect(newDoc?.version).toBe(2);
    expect(store.getDocument(oldId)).toBeNull();
    expect(existsSync(path.join(artifacts.dataDir, "artifacts", "sources", newDoc?.id ?? ""))).toBe(
      true,
    );
  });

  it("preserves existing artifacts when a same-document force commit fails", async () => {
    const file = writeInput("force-fail.pdf", "force-v1-bytes");
    parser.result = (source) =>
      textResult(source, {
        blocks: (documentId) => [makeTextBlock(documentId, 1, 0, "force old content")],
      });
    const first = await engine.addDocuments(file);
    const documentId = first.items[0]?.documentId;
    if (documentId === undefined) throw new Error("expected document id");
    const sourceArtifact = path.join(artifacts.dataDir, "artifacts", "sources", documentId);
    expect(existsSync(sourceArtifact)).toBe(true);

    parser.result = (source) =>
      textResult(source, {
        blocks: (documentId) => [makeTextBlock(documentId, 1, 0, "force new content")],
      });
    db.exec(`
      CREATE TRIGGER fail_force_manifest_update
      BEFORE UPDATE ON index_manifest
      BEGIN
        SELECT RAISE(ABORT, 'force commit boom');
      END;
    `);
    await expect(engine.addDocuments(file, { force: true })).rejects.toBeInstanceOf(StorageError);
    expect(existsSync(sourceArtifact)).toBe(true);
    expect(store.getDocument(documentId)?.version).toBe(1);
    expect(store.getChunks(documentId).map((chunk) => chunk.text)).toEqual(["force old content"]);
    db.exec("DROP TRIGGER fail_force_manifest_update");
  });
});
