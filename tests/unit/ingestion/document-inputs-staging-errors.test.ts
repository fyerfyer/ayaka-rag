import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Rag } from "../../../src/client.js";
import { InvalidArgumentError, ParserError } from "../../../src/errors.js";
import { openDatabase } from "../../../src/storage/sqlite.js";
import { FakeParser } from "../../fakes/fake-parser.js";
import type { FakeVectorStore } from "../../fakes/fake-vector-store.js";
import { FAST_QUEUE_OVERRIDES } from "../../helpers/queue-timing.js";
import {
  bytes,
  createDocumentInputsHarness,
  defaultParserResult,
  FailOnceVectorStore,
  FailSecondUpsertVectorStore,
  stagedFiles,
} from "./document-inputs-helpers.js";

const harness = createDocumentInputsHarness();
const { openRag } = harness;

let tempDir: string;
let dataDir: string;
let parser: FakeParser;
let vectorStore: FakeVectorStore;

describe("document inputs end to end", () => {
  beforeEach(async () => {
    const ctx = await harness.setup();
    tempDir = ctx.tempDir;
    dataDir = ctx.dataDir;
    parser = ctx.parser;
    vectorStore = ctx.vectorStore;
  });

  afterEach(async () => await harness.cleanup());

  it("cleans staged bytes after a completed job with per-file parse failure", async () => {
    const failingParser = new FakeParser();
    failingParser.result = (source) => {
      if (source.filename === "fail.pdf") {
        throw new ParserError("bad parse", { code: "parse_failed", retryable: true });
      }
      return defaultParserResult(source);
    };
    const instance = await openRag({ deps: { parser: failingParser, vectorStore } });
    const failedHandle = await instance.submitDocuments({
      data: bytes("broken payload"),
      filename: "fail.pdf",
    });
    const failedReport = await failedHandle.wait({ timeoutMs: 5000 });
    expect(failedReport).toMatchObject({ total: 1, ingested: 0, skipped: 0, failed: 1 });
    expect(failedReport.items[0]).toMatchObject({
      path: "memory:fail.pdf",
      status: "failed",
      error: { stage: "parse", code: "parse_failed", retryable: true },
    });
    expect(await failedHandle.retry()).toBe("not_failed");
    expect(stagedFiles(dataDir)).toEqual([]);
  });

  it("cleans staged bytes after a completed job with an unsupported source", async () => {
    const selectiveParser = new FakeParser({
      supports: (source) => !source.filename.endsWith(".unsupported"),
    });
    const instance = await openRag({ deps: { parser: selectiveParser, vectorStore } });
    const handle = await instance.submitDocuments({
      data: bytes("unsupported payload"),
      filename: "bad.unsupported",
    });
    const report = await handle.wait({ timeoutMs: 5000 });
    expect(report).toMatchObject({ total: 1, ingested: 0, skipped: 0, failed: 1 });
    expect(report.items[0]?.path).toBe("memory:bad.unsupported");
    expect(stagedFiles(dataDir)).toEqual([]);
  });

  it("retries multi-entry bytes jobs after partial success without losing staging", async () => {
    const retryStore = new FailSecondUpsertVectorStore();
    const instance = await openRag({
      deps: { parser, vectorStore: retryStore },
      queueOverrides: { ...FAST_QUEUE_OVERRIDES, attempts: 2, backoffDelayMs: 10 },
    });
    const handle = await instance.submitDocuments([
      { data: bytes("first multi entry alpha"), filename: "first.pdf" },
      { data: bytes("second multi entry beta"), filename: "second.pdf" },
    ]);
    const report = await handle.wait({ timeoutMs: 5000 });
    expect(report).toMatchObject({ total: 2, ingested: 1, skipped: 1, failed: 0 });
    expect((await instance.listDocuments()).map((doc) => doc.sourcePath).sort()).toEqual([
      "memory:first.pdf",
      "memory:second.pdf",
    ]);
    expect(stagedFiles(dataDir)).toEqual([]);
  });

  it("keeps staged bytes across a retryable job failure and cleans them after retry success", async () => {
    const retryStore = new FailOnceVectorStore();
    const instance = await openRag({
      deps: { parser, vectorStore: retryStore },
      queueOverrides: { ...FAST_QUEUE_OVERRIDES, attempts: 2, backoffDelayMs: 10 },
    });
    const handle = await instance.submitDocuments({
      data: bytes("retryable payload"),
      filename: "retry.pdf",
    });
    const report = await handle.wait({ timeoutMs: 5000 });
    expect(report).toMatchObject({ total: 1, ingested: 1, skipped: 0, failed: 0 });
    expect(stagedFiles(dataDir)).toEqual([]);
  });

  it("fails fast on invalid inputs without staging files, parsing, or enqueueing jobs", async () => {
    const instance = await openRag();
    const filePath = path.join(tempDir, "docs", "valid.pdf");
    mkdirSync(path.dirname(filePath), { recursive: true });
    writeFileSync(filePath, "valid file");
    const data = bytes("bytes payload");
    const tooMany = Object.fromEntries(
      Array.from({ length: 33 }, (_, index) => [`key${index}`, index]),
    );
    const invalidInputs: unknown[] = [
      "",
      "   ",
      null,
      42,
      { path: filePath, data, filename: "both.pdf" },
      { path: filePath, filename: "override.pdf" },
      { path: filePath, metadata: { nested: { a: 1 } } },
      { path: filePath, metadata: { invalid: Number.NaN } },
      { path: filePath, metadata: { "bad key": 1 } },
      { path: filePath, metadata: JSON.parse('{"__proto__":"x"}') },
      { path: filePath, metadata: tooMany },
      { data: "not-bytes", filename: "bad.pdf" },
      { data: new ArrayBuffer(2), filename: "bad.pdf" },
      { data, filename: "" },
      { data, filename: "   " },
      { data, filename: ".." },
      { data, filename: "../evil.pdf" },
      { data, filename: "nested/evil.pdf" },
      { data, filename: "bad.pdf", mimeType: "" },
      { data, filename: "bad.pdf", metadata: { nested: [1] } },
      { data, filename: "bad.pdf", metadata: { long: "x".repeat(1001) } },
      { data, filename: "bad.pdf", metadata: { inf: Number.POSITIVE_INFINITY } },
      [
        { data, filename: "duplicate.pdf" },
        { data: bytes("other bytes"), filename: "duplicate.pdf" },
      ],
    ];
    for (const input of invalidInputs) {
      await expect(
        instance.submitDocuments(input as Parameters<Rag["submitDocuments"]>[0]),
      ).rejects.toBeInstanceOf(InvalidArgumentError);
    }
    expect(parser.parseCalls).toHaveLength(0);
    expect(stagedFiles(dataDir)).toEqual([]);
    const db = openDatabase(path.join(dataDir, "ayaka.sqlite3"));
    try {
      const count = db.prepare("SELECT COUNT(*) AS count FROM ingest_jobs").get() as {
        count: number;
      };
      expect(count.count).toBe(0);
    } finally {
      db.close();
    }

    const emptyMetadataHandle = await instance.submitDocuments({
      path: filePath,
      metadata: {},
    });
    const emptyMetadataReport = await emptyMetadataHandle.wait({ timeoutMs: 5000 });
    expect(emptyMetadataReport).toMatchObject({ total: 1, ingested: 1 });
    const id = emptyMetadataReport.items[0]?.documentId;
    if (id === undefined) throw new Error("expected documentId");
    expect((await instance.getDocument(id))?.userMetadata).toEqual({});
  });

  it("validates mimeType fallback from filename extension for bytes inputs", async () => {
    const instance = await openRag();
    const handle = await instance.submitDocuments([
      { data: bytes("unknown extension alpha"), filename: "data.unknownext" },
      { data: bytes("html content beta"), filename: "page.html", metadata: { kind: "web" } },
      { data: bytes("bitmap bytes gamma"), filename: "scan.bmp" },
    ]);
    const report = await handle.wait({ timeoutMs: 5000 });
    expect(report).toMatchObject({ total: 3, ingested: 3, skipped: 0, failed: 0 });
    const unknownParse = parser.parseCalls.find(
      (call) => call.source.filename === "data.unknownext",
    );
    expect(unknownParse?.source.mimeType).toBeUndefined();
    const htmlParse = parser.parseCalls.find((call) => call.source.filename === "page.html");
    expect(htmlParse?.source.mimeType).toBe("text/html");
    const bmpParse = parser.parseCalls.find((call) => call.source.filename === "scan.bmp");
    expect(bmpParse?.source.mimeType).toBe("image/bmp");
    expect(stagedFiles(dataDir)).toEqual([]);
  });
});
