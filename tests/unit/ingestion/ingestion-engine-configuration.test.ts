import { readFileSync } from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { makeBlockId, makeTableId, sha256Hex } from "../../../src/domain/ids.js";
import type { IngestEvent } from "../../../src/domain/ingest.js";
import { NORMALIZER_VERSION } from "../../../src/domain/versions.js";
import { InvalidArgumentError, ParserError } from "../../../src/errors.js";
import { getChunkingHash } from "../../../src/indexing/chunking/index.js";
import type { IngestionEngine } from "../../../src/ingestion/engine.js";
import { loadLanguageResource } from "../../../src/resources.js";
import type { EvidenceStore } from "../../../src/storage/evidence/index.js";
import type { FakeEmbedder } from "../../fakes/fake-embedder.js";
import { FakeParser } from "../../fakes/fake-parser.js";
import type { FakeVectorStore } from "../../fakes/fake-vector-store.js";
import {
  createIngestionEngineHarness,
  makePage,
  makeTextBlock,
  requireString,
  textResult,
} from "./ingestion-engine-helpers.js";

const harness = createIngestionEngineHarness();
const { makeEngine, writeInput } = harness;

let tempDir: string;
let store: EvidenceStore;
let parser: FakeParser;
let vectorStore: FakeVectorStore;
let embedder: FakeEmbedder;
let engine: IngestionEngine;

describe("IngestionEngine", () => {
  beforeEach(() => {
    const ctx = harness.setup();
    tempDir = ctx.tempDir;
    store = ctx.store;
    parser = ctx.parser;
    vectorStore = ctx.vectorStore;
    embedder = ctx.embedder;
    engine = ctx.engine;
  });

  afterEach(() => harness.cleanup());

  it("re-parses when the parser fingerprint changes", async () => {
    const file = writeInput("fingerprint.pdf", "fingerprint-bytes");
    parser = harness.setParser(new FakeParser({ fingerprint: "fingerprint-v1" }));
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
});
