import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Rag } from "../../src/client.js";
import type { RagConfig, ResolvedQueueConfig } from "../../src/config/index.js";
import {
  AyakaRagError,
  JobError,
  ParserError,
  RagLockedError,
  VectorStoreError,
} from "../../src/errors.js";
import type { VectorRecord } from "../../src/indexing/vectorstores/types.js";
import type { ParseContext, ParseResult, ParserSource } from "../../src/ingestion/parsers/types.js";
import {
  type Block,
  type JobProgress,
  makeBlockId,
  NORMALIZER_VERSION,
  type Page,
} from "../../src/models.js";
import { INGEST_JOB_NAME } from "../../src/queue/constants.js";
import { autoJobId, buildIngestJobData } from "../../src/queue/job-data.js";
import { claimNextJob, enqueueJob, getJob } from "../../src/queue/sqlite-store.js";
import { openDatabase } from "../../src/storage/sqlite.js";
import { FakeEmbeddingServer } from "../fakes/fake-embedding-server.js";
import { FakeParser } from "../fakes/fake-parser.js";
import { FakeVectorStore } from "../fakes/fake-vector-store.js";
import { openRagForTest } from "../helpers/queue-timing.js";

function makeTextBlock(
  documentId: string,
  pageIndex: number,
  orderIndex: number,
  text: string,
): Block {
  return {
    id: makeBlockId(documentId, pageIndex, orderIndex),
    documentId,
    pageIndex,
    orderIndex,
    type: "text",
    text,
    sectionPath: ["Body"],
    bbox: null,
    level: null,
    metadata: {},
  };
}

function textResult(source: ParserSource, text?: string): ParseResult {
  const page: Page = { documentId: source.documentId, pageIndex: 1, width: null, height: null };
  return {
    title: `Doc ${source.filename}`,
    pages: [page],
    blocks: [
      makeTextBlock(source.documentId, 1, 0, text ?? `searchable content of ${source.filename}`),
    ],
    tables: [],
    cells: [],
    imageAssets: [],
    parserVersion: "fake-1",
    parserFingerprint: "fake-parser-fingerprint",
    normalizerVersion: NORMALIZER_VERSION,
  };
}

class FlakyVectorStore extends FakeVectorStore {
  retryableFailAt: number | null = null;
  permanentFailAt: number | null = null;
  failedAttempts = 0;
  totalUpsertAttempts = 0;

  override async upsert(records: VectorRecord[]): Promise<void> {
    this.totalUpsertAttempts += 1;
    if (this.permanentFailAt === this.totalUpsertAttempts) {
      this.failedAttempts += 1;
      throw new VectorStoreError("permanent upsert failure", {
        code: "operation_failed",
        retryable: false,
      });
    }
    if (this.retryableFailAt === this.totalUpsertAttempts) {
      this.failedAttempts += 1;
      throw new VectorStoreError("temporary upsert failure", {
        code: "unavailable",
        retryable: true,
      });
    }
    await super.upsert(records);
  }
}

async function waitUntil(
  condition: () => boolean | Promise<boolean>,
  timeoutMs = 5000,
  label = "condition",
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await condition()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`Timed out waiting for ${label}`);
}

async function expectError(
  promise: Promise<unknown>,
  errorClass: new (...args: never[]) => Error,
  code?: string,
): Promise<Error> {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(errorClass);
    if (code !== undefined) {
      expect((error as { code?: string }).code).toBe(code);
    }
    return error as Error;
  }
  throw new Error(`Expected rejection with ${errorClass.name}`);
}

describe("internal SQLite durable queue end-to-end (automatic worker)", () => {
  let tempDir: string;
  let dataDir: string;
  let dbPath: string;
  let server: FakeEmbeddingServer;
  let serverUrl: string;
  let parser: FakeParser;
  let vectorStore: FlakyVectorStore;
  let rags: Rag[] = [];

  beforeEach(async () => {
    rags = [];
    tempDir = mkdtempSync(path.join(os.tmpdir(), "ayaka-sqlite-queue-"));
    dataDir = path.join(tempDir, "kb");
    dbPath = path.join(dataDir, "ayaka.sqlite3");
    server = new FakeEmbeddingServer({ dimension: 8 });
    serverUrl = (await server.start()).url;
    parser = new FakeParser();
    parser.result = (source) => textResult(source);
    vectorStore = new FlakyVectorStore();
  });

  afterEach(async () => {
    for (const rag of rags.reverse()) {
      try {
        await rag.close();
      } catch {
        // Preserve the test failure that left the instance open.
      }
    }
    rags = [];
    await server.close();
    rmSync(tempDir, { recursive: true, force: true });
  });

  function writeFile(name: string, content = `bytes for ${name}`): string {
    const dir = path.join(tempDir, "inputs");
    mkdirSync(dir, { recursive: true });
    const filePath = path.join(dir, name);
    writeFileSync(filePath, content);
    return filePath;
  }

  async function openRag(
    options: {
      overrides?: Partial<ResolvedQueueConfig>;
      deps?: { parser: FakeParser; vectorStore: FakeVectorStore };
      embeddingModel?: string;
    } = {},
  ): Promise<Rag> {
    const config: RagConfig = {
      dataDir,
      language: "en",
      embedding: {
        endpoint: `${serverUrl}/v1/embeddings`,
        model: options.embeddingModel ?? "fake-embed-model",
        batchSize: 8,
        timeoutMs: 5000,
      },
      ingest: { parseConcurrency: 2, upsertBatchSize: 2 },
    };
    const rag = await openRagForTest(
      config,
      options.deps ?? { parser, vectorStore },
      options.overrides,
    );
    rags.push(rag);
    return rag;
  }

  function readJob(id: string) {
    const db = openDatabase(dbPath);
    try {
      return getJob(db, id);
    } finally {
      db.close();
    }
  }

  function gatedParserResult(mode: "abort" | "release"): {
    result: (source: ParserSource, context?: ParseContext) => Promise<ParseResult>;
    entered: Promise<void>;
    release: () => void;
    wasAborted: () => boolean;
  } {
    let markEntered: () => void = () => {};
    const entered = new Promise<void>((resolve) => {
      markEntered = resolve;
    });
    let releaseGate: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      releaseGate = resolve;
    });
    let aborted = false;
    const result = async (source: ParserSource, context?: ParseContext) => {
      markEntered();
      await new Promise<void>((resolve, reject) => {
        const signal = context?.signal;
        if (signal?.aborted) {
          aborted = true;
          reject(
            new ParserError("parse aborted", {
              code: "aborted",
              retryable: false,
              cause: signal.reason,
            }),
          );
          return;
        }
        const onAbort = (): void => {
          aborted = true;
          reject(
            new ParserError("parse aborted", {
              code: "aborted",
              retryable: false,
              cause: signal?.reason,
            }),
          );
        };
        signal?.addEventListener("abort", onAbort, { once: true });
        if (mode === "abort") {
          // Only completes via abort signal.
          return;
        }
        void gate.then(() => {
          signal?.removeEventListener("abort", onAbort);
          resolve();
        });
      });
      return textResult(source);
    };
    return { result, entered, release: releaseGate, wasAborted: () => aborted };
  }

  it("persists completed jobs across reopen, waits with progress, skips already ingested, and uses auto ids", async () => {
    const file = writeFile("persist.pdf", "persist bytes");
    const first = await openRag();
    const handle = await first.submitDocuments(file);
    expect(handle.id).toMatch(/^job-[0-9a-f-]+$/);
    expect("queueName" in handle).toBe(false);
    const secondHandle = await first.submitDocuments([]);
    expect(secondHandle.id).toMatch(/^job-[0-9a-f-]+$/);
    expect(secondHandle.id).not.toBe(handle.id);
    await expect(secondHandle.wait({ timeoutMs: 5000 })).resolves.toMatchObject({
      total: 0,
      ingested: 0,
      skipped: 0,
      failed: 0,
      items: [],
    });
    await expect(first.submitDocuments(file, { jobId: "removed" } as never)).rejects.toMatchObject({
      name: "InvalidArgumentError",
    });

    const progress: JobProgress[] = [];
    const report = await handle.wait({
      timeoutMs: 5000,
      onProgress: (p) => progress.push(p),
    });
    expect(report).toMatchObject({ total: 1, ingested: 1, skipped: 0, failed: 0 });
    expect(progress.length).toBeGreaterThan(0);
    expect(progress.at(-1)).toMatchObject({ stage: "completed", percent: 100 });
    const snapshot = await handle.snapshot();
    expect(snapshot).toMatchObject({
      id: handle.id,
      state: "completed",
      attemptsMade: 0,
      maxAttempts: 3,
      cancelled: false,
    });
    expect(snapshot.result).toEqual(report);
    expect(snapshot.progress).toMatchObject({
      stage: "completed",
      completed: 1,
      total: 1,
      percent: 100,
    });
    expect(await handle.retry()).toBe("not_failed");
    await first.close();
    rags = rags.filter((item) => item !== first);

    const reopenedParser = new FakeParser();
    reopenedParser.result = (source) => textResult(source);
    const second = await openRag({
      deps: { parser: reopenedParser, vectorStore },
    });
    const repeatHandle = await second.submitDocuments(file);
    const repeat = await repeatHandle.wait({ timeoutMs: 5000 });
    expect(repeat).toMatchObject({ total: 1, ingested: 0, skipped: 1, failed: 0 });
    expect(repeat.items[0]).toMatchObject({
      status: "skipped",
      reason: "already_ingested",
      cacheHit: true,
    });
    expect(reopenedParser.parseCalls).toHaveLength(0);
    expect(parser.parseCalls).toHaveLength(1);
    const search = await second.search("searchable content persist.pdf");
    expect(search.hits.length).toBeGreaterThan(0);
  });

  it("leaves pending jobs waiting across reopen and drains them when the next submit starts the worker", async () => {
    const fileA = writeFile("pending-a.pdf", "pending a bytes");
    const fileB = writeFile("pending-b.pdf", "pending b bytes");
    const fileC = writeFile("pending-c.pdf", "pending c bytes");
    const gate = gatedParserResult("release");
    parser.result = (source, context) => {
      if (source.filename === "pending-a.pdf") return gate.result(source, context);
      return textResult(source);
    };
    const first = await openRag();
    const handleA = await first.submitDocuments(fileA);
    await gate.entered;
    const handleB = await first.submitDocuments(fileB);
    expect((await handleB.snapshot()).state).toBe("waiting");

    const closePromise = first.close();
    gate.release();
    await closePromise;
    rags = rags.filter((item) => item !== first);
    expect(readJob(handleA.id)?.state).toBe("completed");
    expect(readJob(handleB.id)?.state).toBe("waiting");
    await expect(handleB.snapshot()).rejects.toMatchObject({ code: "closed" });

    const reopenedParser = new FakeParser();
    reopenedParser.result = (source) => textResult(source);
    const reopenedStore = new FlakyVectorStore();
    const second = await openRag({
      deps: { parser: reopenedParser, vectorStore: reopenedStore },
    });
    await new Promise((resolve) => setImmediate(resolve));
    expect(readJob(handleB.id)?.state).toBe("waiting");

    const handleC = await second.submitDocuments(fileC);
    const reportC = await handleC.wait({ timeoutMs: 5000 });
    expect(reportC).toMatchObject({ total: 1, ingested: 1, skipped: 0, failed: 0 });
    const persistedB = readJob(handleB.id);
    expect(persistedB).toMatchObject({ state: "completed", attempts: 0, cancelled: false });
    expect(JSON.parse(persistedB?.resultJson ?? "null")).toMatchObject({
      total: 1,
      ingested: 1,
      skipped: 0,
      failed: 0,
    });
  });

  it("reports progress during a gated parse and handles empty no-op jobs", async () => {
    const file = writeFile("gate.pdf");
    const gate = gatedParserResult("release");
    parser.result = gate.result;
    const rag = await openRag();
    const handle = await rag.submitDocuments(file);
    const progress: JobProgress[] = [];
    const waitPromise = handle.wait({ timeoutMs: 5000, onProgress: (p) => progress.push(p) });
    await gate.entered;
    await waitUntil(
      async () => {
        const snap = await handle.snapshot();
        return snap.progress !== null && snap.progress.stage === "parse";
      },
      3000,
      "parse progress snapshot",
    );
    const during = await handle.snapshot();
    expect(during.state).toBe("active");
    expect(during.progress).toMatchObject({
      stage: "parse",
      total: 1,
      currentPath: file,
    });
    gate.release();
    const report = await waitPromise;
    expect(report.ingested).toBe(1);
    expect(progress.some((p) => p.stage === "parse")).toBe(true);
    expect(progress.at(-1)).toMatchObject({ stage: "completed", percent: 100 });

    const emptyHandle = await rag.submitDocuments([]);
    const emptyReport = await emptyHandle.wait({ timeoutMs: 5000 });
    expect(emptyReport).toEqual({
      total: 0,
      ingested: 0,
      skipped: 0,
      failed: 0,
      items: [],
      indexVersion: report.indexVersion,
    });
  });

  it("retries transient infrastructure failures with backoff and skips committed documents", async () => {
    const fileA = writeFile("a.pdf", "alpha bytes");
    const fileB = writeFile("b.pdf", "beta bytes");
    vectorStore.retryableFailAt = 2;
    const rag = await openRag();
    const handle = await rag.submitDocuments([fileA, fileB]);
    const started = Date.now();
    const report = await handle.wait({ timeoutMs: 10000 });
    expect(Date.now() - started).toBeGreaterThanOrEqual(20);
    expect(vectorStore.failedAttempts).toBe(1);
    expect(vectorStore.calls.upsert).toHaveLength(2);
    expect(report).toMatchObject({ total: 2, ingested: 1, skipped: 1, failed: 0 });
    expect(report.items[0]).toMatchObject({
      status: "skipped",
      reason: "already_ingested",
      cacheHit: true,
    });
    expect(report.items[1]).toMatchObject({ status: "ingested" });
    const snapshot = await handle.snapshot();
    expect(snapshot).toMatchObject({ state: "completed", attemptsMade: 1, cancelled: false });
    expect(await rag.status()).toMatchObject({
      state: "ready",
      counts: { documents: 2, chunks: 2 },
    });
  });

  it("fails permanent errors without retry, supports retry() requeue, and records per-file ParserError", async () => {
    const missing = path.join(tempDir, "inputs", "does-not-exist.pdf");
    const rag = await openRag();

    const missingHandle = await rag.submitDocuments(missing);
    const missingError = await expectError(
      missingHandle.wait({ timeoutMs: 5000 }),
      JobError,
      "job_failed",
    );
    expect(missingError.message).toContain("InvalidArgumentError[invalid_argument]");
    expect((missingError as JobError).attemptsMade).toBe(1);
    const missingSnapshot = await missingHandle.snapshot();
    expect(missingSnapshot).toMatchObject({
      state: "failed",
      attemptsMade: 1,
      cancelled: false,
    });
    expect(missingSnapshot.failedReason).toContain("Cannot access path");

    const permanentFile = writeFile("permanent.pdf", "permanent bytes");
    vectorStore.permanentFailAt = 1;
    const permanentHandle = await rag.submitDocuments(permanentFile);
    const permanentError = await expectError(
      permanentHandle.wait({ timeoutMs: 5000 }),
      JobError,
      "job_failed",
    );
    expect(permanentError.message).toContain("VectorStoreError[operation_failed]");
    const permanentSnapshot = await permanentHandle.snapshot();
    expect(permanentSnapshot).toMatchObject({
      state: "failed",
      attemptsMade: 1,
      cancelled: false,
    });
    expect(await permanentHandle.retry()).toBe("requeued");
    const retried = await permanentHandle.wait({ timeoutMs: 5000 });
    expect(retried).toMatchObject({ total: 1, ingested: 1, skipped: 0, failed: 0 });
    expect(await permanentHandle.snapshot()).toMatchObject({
      state: "completed",
      attemptsMade: 0,
    });
    expect(await permanentHandle.cancel("late")).toBe("already_finished");

    const goodFile = writeFile("good.pdf", "good bytes");
    const badFile = writeFile("bad.pdf", "bad bytes");
    parser.result = (source) => {
      if (source.filename === "bad.pdf") {
        throw new ParserError("bad parse", { code: "parse_failed", retryable: true });
      }
      return textResult(source);
    };
    const partialHandle = await rag.submitDocuments([goodFile, badFile]);
    const partial = await partialHandle.wait({ timeoutMs: 5000 });
    expect(partial).toMatchObject({ total: 2, ingested: 1, skipped: 0, failed: 1 });
    expect(partial.items[1]).toMatchObject({
      path: badFile,
      status: "failed",
      error: { stage: "parse", code: "parse_failed", message: "bad parse", retryable: true },
    });
    expect((await partialHandle.snapshot()).state).toBe("completed");
  });

  it("cancels waiting jobs via retry(), and cancels active jobs through AbortSignal", async () => {
    const blockerGate = gatedParserResult("release");
    const activeGate = gatedParserResult("abort");
    parser.result = (source, context) => {
      if (source.filename === "blocker.pdf") return blockerGate.result(source, context);
      if (source.filename === "active.pdf") return activeGate.result(source, context);
      return textResult(source);
    };
    const blockerFile = writeFile("blocker.pdf", "blocker bytes");
    const queuedFile = writeFile("queued.pdf", "queued bytes");
    const rag = await openRag();
    const blocker = await rag.submitDocuments(blockerFile);
    await blockerGate.entered;

    const queued = await rag.submitDocuments(queuedFile);
    expect((await queued.snapshot()).state).toBe("waiting");
    expect(await queued.cancel("stop queued")).toBe("removed");
    const queuedSnapshot = await queued.snapshot();
    expect(queuedSnapshot).toMatchObject({
      state: "failed",
      cancelled: true,
      attemptsMade: 0,
    });
    expect(queuedSnapshot.failedReason).toBe("AyakaJobCancelled: stop queued");
    const queuedError = await expectError(
      queued.wait({ timeoutMs: 1000 }),
      JobError,
      "job_cancelled",
    );
    expect(queuedError.message).toContain("stop queued");
    expect(await queued.cancel()).toBe("already_finished");
    expect(parser.parseCalls.map((call) => call.source.filename)).not.toContain("queued.pdf");
    expect(await queued.retry()).toBe("requeued");
    blockerGate.release();
    const [blockerReport, queuedReport] = await Promise.all([
      blocker.wait({ timeoutMs: 5000 }),
      queued.wait({ timeoutMs: 5000 }),
    ]);
    expect(blockerReport).toMatchObject({ total: 1, ingested: 1, skipped: 0, failed: 0 });
    expect(queuedReport).toMatchObject({ total: 1, ingested: 1, skipped: 0, failed: 0 });
    expect((await queued.snapshot()).cancelled).toBe(false);

    const activeFile = writeFile("active.pdf", "active bytes");
    const active = await rag.submitDocuments(activeFile);
    await activeGate.entered;
    expect(await active.cancel("user stop")).toBe("requested");
    const activeError = await expectError(
      active.wait({ timeoutMs: 5000 }),
      JobError,
      "job_cancelled",
    );
    expect(activeError.message).toContain("user stop");
    expect((activeError as JobError).attemptsMade).toBe(1);
    expect(activeGate.wasAborted()).toBe(true);
    const activeSnapshot = await active.snapshot();
    expect(activeSnapshot).toMatchObject({
      state: "failed",
      attemptsMade: 1,
      cancelled: true,
    });
    expect(activeSnapshot.failedReason).toBe("AyakaJobCancelled: user stop");
    expect((await rag.status()).counts.documents).toBe(2);
    expect(vectorStore.points.size).toBe(2);
  });

  it("recovers an expired active lease via stalled recovery after reopen and processes the job", async () => {
    const file = writeFile("stalled.pdf", "stalled bytes");
    const init = await openRag();
    await init.close();
    rags = rags.filter((item) => item !== init);

    const jobId = autoJobId();
    const setup = openDatabase(dbPath);
    try {
      const data = buildIngestJobData(
        [
          {
            sourceKey: file,
            readPath: file,
            filename: path.basename(file),
            metadata: {},
            staged: false,
          },
        ],
        false,
      );
      enqueueJob(
        setup,
        {
          id: jobId,
          name: INGEST_JOB_NAME,
          dataJson: JSON.stringify(data),
          maxAttempts: 3,
          backoffDelayMs: 30,
          now: Date.now() - 10_000,
        },
        { keepCompleted: 10, keepFailed: 10 },
      );
      const claim = claimNextJob(
        setup,
        {
          owner: "dead-worker",
          now: Date.now() - 10_000,
          lockDurationMs: 1,
          maxStalledCount: 2,
        },
        { keepCompleted: 10, keepFailed: 10 },
      );
      expect(claim.job?.id).toBe(jobId);
      expect(getJob(setup, jobId)?.state).toBe("active");
    } finally {
      setup.close();
    }

    const rag = await openRag({
      overrides: { maxStalledCount: 2, lockDurationMs: 300, stalledIntervalMs: 100 },
    });
    const trigger = await rag.submitDocuments([]);
    await trigger.wait({ timeoutMs: 5000 });
    const persisted = readJob(jobId);
    expect(persisted).toMatchObject({
      state: "completed",
      stalledCount: 1,
      cancelled: false,
    });
    expect(JSON.parse(persisted?.resultJson ?? "null")).toMatchObject({
      total: 1,
      ingested: 1,
      skipped: 0,
      failed: 0,
    });
    expect((await rag.status()).counts.documents).toBe(1);
  });

  it("serializes concurrent submitDocuments through the single internal worker", async () => {
    const fileA = writeFile("serial-a.pdf", "serial a bytes");
    const fileB = writeFile("serial-b.pdf", "serial b bytes");
    parser.result = async (source) => {
      await new Promise((resolve) => setTimeout(resolve, 30));
      return textResult(source);
    };
    const rag = await openRag();
    const [handleA, handleB] = await Promise.all([
      rag.submitDocuments(fileA),
      rag.submitDocuments(fileB),
    ]);
    expect(handleA.id).not.toBe(handleB.id);
    const [reportA, reportB] = await Promise.all([
      handleA.wait({ timeoutMs: 8000 }),
      handleB.wait({ timeoutMs: 8000 }),
    ]);
    expect(reportA).toMatchObject({ total: 1, ingested: 1, skipped: 0, failed: 0 });
    expect(reportB).toMatchObject({ total: 1, ingested: 1, skipped: 0, failed: 0 });
    expect(parser.maxConcurrentParses).toBe(1);
    expect((await rag.status()).counts.documents).toBe(2);
  });

  it("rejects a second Rag.open on the same dataDir with RagLockedError and allows reopen after close", async () => {
    const first = await openRag();
    const lockPath = path.join(dataDir, ".rag.lock");
    expect(existsSync(lockPath)).toBe(true);
    const locked = await expectError(openRag(), RagLockedError, "rag_locked");
    expect((locked as RagLockedError).owner).toMatchObject({
      pid: process.pid,
      hostname: os.hostname(),
      owner: expect.stringContaining("rag:"),
    });
    expect(parser.closeCalls).toBe(0);
    expect((await first.status()).state).toBe("empty");
    await first.close();
    rags = rags.filter((item) => item !== first);
    expect(existsSync(lockPath)).toBe(false);
    const reopened = await openRag();
    expect((await reopened.status()).state).toBe("empty");
  });

  it("waits for the active job during graceful close, persists completion, and applies retention", async () => {
    const file = writeFile("graceful.pdf", "graceful bytes");
    const gate = gatedParserResult("release");
    parser.result = gate.result;
    const rag = await openRag();
    const handle = await rag.submitDocuments(file);
    await gate.entered;
    let closeResolved = false;
    const closePromise = rag.close().then(() => {
      closeResolved = true;
    });
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(closeResolved).toBe(false);
    gate.release();
    await closePromise;
    expect(closeResolved).toBe(true);
    rags = rags.filter((item) => item !== rag);
    await expect(handle.snapshot()).rejects.toMatchObject({
      name: "AyakaRagError",
      code: "closed",
    });
    const persisted = readJob(handle.id);
    expect(persisted).toMatchObject({
      id: handle.id,
      state: "completed",
      attempts: 0,
      cancelled: false,
    });
    expect(JSON.parse(persisted?.resultJson ?? "null")).toMatchObject({ total: 1, ingested: 1 });

    const newParser = new FakeParser();
    newParser.result = (source) => textResult(source);
    const newStore = new FlakyVectorStore();
    const file2 = writeFile("second.pdf", "second bytes");
    const file3 = writeFile("third.pdf", "third bytes");
    const ragRetention = await openRag({
      overrides: { keepCompleted: 1, keepFailed: 1 },
      deps: { parser: newParser, vectorStore: newStore },
    });
    const h2 = await ragRetention.submitDocuments(file2);
    await h2.wait({ timeoutMs: 5000 });
    const h3 = await ragRetention.submitDocuments(file3);
    await h3.wait({ timeoutMs: 5000 });
    expect((await h2.snapshot()).state).toBe("unknown");
    await expectError(h2.wait({ timeoutMs: 100 }), JobError, "job_not_found");
    expect((await h3.snapshot()).state).toBe("completed");
  });

  it("surfaces corrupted progress/result payloads as JobError(queue_error)", async () => {
    const file = writeFile("corrupt.pdf", "corrupt bytes");
    const rag = await openRag();
    const handle = await rag.submitDocuments(file);
    await handle.wait({ timeoutMs: 5000 });
    const db = openDatabase(dbPath);
    try {
      db.prepare("UPDATE ingest_jobs SET progress_json = ? WHERE id = ?").run("{broken", handle.id);
      const error = await expectError(handle.snapshot(), JobError, "queue_error");
      expect(error.message).toContain("corrupt progress JSON");
      db.prepare("UPDATE ingest_jobs SET progress_json = NULL, result_json = ? WHERE id = ?").run(
        "{broken",
        handle.id,
      );
      await expectError(handle.snapshot(), JobError, "queue_error");
    } finally {
      db.close();
    }
  });

  it("waits for the active job on close, rejects pending waits with queue_closed, and closes idempotently", async () => {
    const fileA = writeFile("worker-a.pdf", "worker a bytes");
    const fileB = writeFile("worker-b.pdf", "worker b bytes");
    const gate = gatedParserResult("release");
    parser.result = (source, context) => {
      if (source.filename === "worker-a.pdf") return gate.result(source, context);
      return textResult(source);
    };
    const rag = await openRag();
    const handleA = await rag.submitDocuments(fileA);
    await gate.entered;
    const handleB = await rag.submitDocuments(fileB);
    expect((await handleB.snapshot()).state).toBe("waiting");
    const timeoutError = await expectError(
      handleB.wait({ timeoutMs: 30 }),
      JobError,
      "wait_timeout",
    );
    expect((timeoutError as JobError).retryable).toBe(true);

    const waitA = handleA.wait({ timeoutMs: 5000 });
    const waitB = handleB.wait({ timeoutMs: 5000 });
    let closeResolved = false;
    const closePromise = rag.close().then(() => {
      closeResolved = true;
    });
    await expectError(waitA, JobError, "queue_closed");
    await expectError(waitB, JobError, "queue_closed");
    expect(closeResolved).toBe(false);
    gate.release();
    await closePromise;
    expect(closeResolved).toBe(true);
    rags = rags.filter((item) => item !== rag);
    await expect(rag.close()).resolves.toBeUndefined();
    await expectError(handleA.snapshot(), AyakaRagError, "closed");
    expect(readJob(handleA.id)?.state).toBe("completed");
    expect(readJob(handleB.id)?.state).toBe("waiting");
  });

  it("consumes legacy v1 job data with paths and persists the resulting document", async () => {
    const file = writeFile("legacy-v1.pdf", "legacy v1 bytes");
    const init = await openRag();
    await init.close();
    rags = rags.filter((item) => item !== init);

    const jobId = autoJobId();
    const setup = openDatabase(dbPath);
    try {
      enqueueJob(
        setup,
        {
          id: jobId,
          name: INGEST_JOB_NAME,
          dataJson: JSON.stringify({ version: 1, paths: [file], force: false }),
          maxAttempts: 3,
          backoffDelayMs: 30,
          now: Date.now(),
        },
        { keepCompleted: 10, keepFailed: 10 },
      );
    } finally {
      setup.close();
    }

    const rag = await openRag();
    const trigger = await rag.submitDocuments([]);
    await trigger.wait({ timeoutMs: 5000 });
    await waitUntil(() => readJob(jobId)?.state === "completed", 5000, "legacy v1 job completion");
    expect(JSON.parse(readJob(jobId)?.resultJson ?? "null")).toMatchObject({
      total: 1,
      ingested: 1,
      skipped: 0,
      failed: 0,
      items: [{ path: file, status: "ingested" }],
    });
    expect((await rag.status()).counts.documents).toBe(1);
  });

  it("rejects wait when onProgress throws without aborting the job", async () => {
    const file = writeFile("progress-throw.pdf", "progress throw bytes");
    const gate = gatedParserResult("release");
    parser.result = gate.result;
    const rag = await openRag();
    const handle = await rag.submitDocuments(file);
    const waitOutcome = handle
      .wait({
        timeoutMs: 5000,
        onProgress: () => {
          throw new Error("progress callback boom");
        },
      })
      .then(
        () => null,
        (error: unknown) => error,
      );
    await gate.entered;
    gate.release();
    const error = await waitOutcome;
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toContain("progress callback boom");
    const report = await handle.wait({ timeoutMs: 5000 });
    expect(report).toMatchObject({ total: 1, ingested: 1 });
    expect((await handle.snapshot()).state).toBe("completed");
  });
});
