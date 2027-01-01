import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import type { ResolvedQueueConfig } from "../../src/config/index.js";
import type { IngestReport, JobProgress } from "../../src/contracts/jobs.js";
import type { IngestEvent } from "../../src/domain/ingest.js";
import {
  ConfigError,
  EmbeddingError,
  IngestCancelledError,
  IngestLockedError,
  InvalidArgumentError,
  JobError,
  StorageError,
  VectorStoreError,
} from "../../src/errors.js";
import type { IngestInput } from "../../src/ingestion/inputs.js";
import { CANCEL_REASON_PREFIX, INGEST_JOB_NAME } from "../../src/queue/constants.js";
import {
  autoJobId,
  buildIngestJobData,
  parseIngestJobData,
  validateSubmitOptions,
  validateSubmitPaths,
  validateWaitOptions,
} from "../../src/queue/job-data.js";
import {
  IngestProgressTracker,
  parseIngestReport,
  parseJobProgress,
} from "../../src/queue/progress.js";
import { SqliteQueueBackend } from "../../src/queue/sqlite/index.js";
import {
  type ExecuteIngestJobInput,
  executeIngestJob,
  formatJobError,
} from "../../src/queue/worker-core.js";
import { openDatabase } from "../../src/storage/sqlite.js";

const sampleReport: IngestReport = {
  total: 1,
  ingested: 1,
  skipped: 0,
  failed: 0,
  items: [
    {
      path: "/tmp/a.pdf",
      status: "ingested",
      documentId: "doc-1",
      filename: "a.pdf",
      sourceHash: "hash",
      pageCount: 1,
      blockCount: 1,
      chunkCount: 1,
      parserVersion: "fake-1",
      cacheHit: false,
    },
  ],
  indexVersion: "version",
};

describe("queue job data and options", () => {
  it("validates paths and auto job ids", () => {
    expect(validateSubmitPaths("relative/file.pdf")).toEqual([
      `${process.cwd()}/relative/file.pdf`,
    ]);
    expect(validateSubmitPaths(["a.pdf", "/tmp/b.pdf"])).toEqual([
      `${process.cwd()}/a.pdf`,
      "/tmp/b.pdf",
    ]);
    expect(validateSubmitPaths([])).toEqual([]);
    for (const invalid of [null, 12, [""], ["  "], [1], " "]) {
      expect(() => validateSubmitPaths(invalid)).toThrow(InvalidArgumentError);
    }
    const first = autoJobId();
    const second = autoJobId();
    expect(first).toMatch(/^job-[0-9a-f-]+$/);
    expect(second).toMatch(/^job-[0-9a-f-]+$/);
    expect(first).not.toBe(second);
  });

  it("validates submit and wait options strictly, including removed jobId", () => {
    expect(validateSubmitOptions(undefined)).toEqual({ force: false });
    expect(validateSubmitOptions({})).toEqual({ force: false });
    expect(validateSubmitOptions({ force: true })).toEqual({ force: true });
    for (const invalid of [
      null,
      [],
      { force: "yes" },
      { unknown: true },
      { force: true, jobId: "job-1" },
      { jobId: "job-1" },
    ]) {
      expect(() => validateSubmitOptions(invalid)).toThrow(InvalidArgumentError);
    }
    expect(() => validateSubmitOptions({ jobId: "job-1" })).toThrow(/jobId/);

    expect(validateWaitOptions(undefined)).toEqual({});
    const onProgress = (): void => {};
    expect(validateWaitOptions({ timeoutMs: 10, onProgress })).toEqual({
      timeoutMs: 10,
      onProgress,
    });
    for (const invalid of [
      null,
      [],
      { timeoutMs: 0 },
      { timeoutMs: -5 },
      { timeoutMs: 1.5 },
      { timeoutMs: "10" },
      { onProgress: "nope" },
      { extra: true },
    ]) {
      expect(() => validateWaitOptions(invalid)).toThrow(InvalidArgumentError);
    }
  });

  it("builds and parses v2 ingest job data and remains compatible with v1 paths data", () => {
    const entries: IngestInput[] = [
      {
        sourceKey: "memory:report.pdf",
        readPath: "/tmp/kb/cache/submissions/uuid/report.pdf",
        filename: "report.pdf",
        mimeType: "application/pdf",
        metadata: { tenant: "acme", version: 2, public: true },
        staged: true,
      },
      {
        sourceKey: "/tmp/a.pdf",
        readPath: "/tmp/a.pdf",
        filename: "a.pdf",
        metadata: {},
        staged: false,
      },
    ];
    const data = buildIngestJobData(entries, true);
    expect(data).toEqual({ version: 2, force: true, entries });
    expect(parseIngestJobData(data)).toEqual({ success: true, data });

    const v1 = parseIngestJobData({
      version: 1,
      paths: ["/tmp/a.pdf"],
      force: false,
    });
    expect(v1).toEqual({
      success: true,
      data: {
        version: 2,
        force: false,
        entries: [
          {
            sourceKey: "/tmp/a.pdf",
            readPath: "/tmp/a.pdf",
            filename: "a.pdf",
            metadata: {},
            staged: false,
          },
        ],
      },
    });

    for (const invalid of [
      {},
      { version: 3, paths: [], force: false },
      { version: 2, entries: [], force: false, paths: [] },
      { version: 2, entries: [{ ...entries[0], extra: 1 }], force: false },
      { version: 2, entries: [{ ...entries[0], metadata: { nested: { a: 1 } } }], force: false },
      { version: 2, entries: [{ ...entries[0], staged: "true" }], force: false },
      { version: 2, entries: [{ ...entries[0], metadata: {} }], force: "false" },
      { version: 1, paths: [""], force: false },
      { version: 1, paths: [], force: "false" },
      { version: 1, paths: [], force: false, extra: 1 },
    ]) {
      const result = parseIngestJobData(invalid);
      expect(result.success).toBe(false);
    }
  });
});

describe("queue progress and result guards", () => {
  it("tracks IngestEvent stream into JobProgress snapshots", () => {
    const tracker = new IngestProgressTracker();
    expect(tracker.current()).toEqual({
      stage: "queued",
      completed: 0,
      total: 0,
      percent: 0,
    });
    const events: IngestEvent[] = [
      { type: "discover", total: 2 },
      { type: "file", path: "/a.pdf", status: "started", stage: "parse" },
      { type: "progress", path: "/a.pdf", stage: "embed", completed: 2, total: 5 },
      { type: "file", path: "/a.pdf", status: "done", documentId: "doc-a" },
      { type: "file", path: "/b.pdf", status: "started", stage: "parse" },
      { type: "file", path: "/b.pdf", status: "failed" },
    ];
    const snapshots = events.map((event) => tracker.onEvent(event));
    expect(snapshots[0]).toEqual({
      stage: "discover",
      completed: 0,
      total: 2,
      percent: 0,
    });
    expect(snapshots[1]).toEqual({
      stage: "parse",
      completed: 0,
      total: 2,
      percent: 0,
      currentPath: "/a.pdf",
    });
    expect(snapshots[2]).toEqual({
      stage: "embed",
      completed: 0,
      total: 2,
      percent: 0,
      currentPath: "/a.pdf",
      stageCompleted: 2,
      stageTotal: 5,
    });
    expect(snapshots[3]).toEqual({
      stage: "embed",
      completed: 1,
      total: 2,
      percent: 50,
      currentPath: "/a.pdf",
    });
    expect(snapshots[5]).toEqual({
      stage: "parse",
      completed: 2,
      total: 2,
      percent: 100,
      currentPath: "/b.pdf",
    });
    expect(tracker.markCompleted()).toEqual({
      stage: "completed",
      completed: 2,
      total: 2,
      percent: 100,
      currentPath: "/b.pdf",
    });

    const cancelled = new IngestProgressTracker();
    cancelled.onEvent({ type: "discover", total: 1 });
    expect(cancelled.markCancelled()).toEqual({
      stage: "cancelled",
      completed: 0,
      total: 1,
      percent: 0,
    });
    const empty = new IngestProgressTracker();
    expect(empty.markCompleted()).toEqual({
      stage: "completed",
      completed: 0,
      total: 0,
      percent: 100,
    });
    expect(empty.markFailed()).toEqual({
      stage: "failed",
      completed: 0,
      total: 0,
      percent: 0,
    });
  });

  it("validates job progress and report payloads", () => {
    expect(parseJobProgress(undefined)).toBeNull();
    expect(parseJobProgress(0)).toBeNull();
    const progress: JobProgress = {
      stage: "embed",
      completed: 1,
      total: 2,
      percent: 50,
      currentPath: "/a.pdf",
      stageCompleted: 3,
      stageTotal: 5,
    };
    expect(parseJobProgress(progress)).toEqual(progress);
    for (const invalid of [
      {},
      { stage: "bogus", completed: 0, total: 0, percent: 0 },
      { stage: "queued", completed: -1, total: 0, percent: 0 },
      { stage: "queued", completed: 0, total: 0, percent: 101 },
      { ...progress, extra: true },
    ]) {
      expect(() => parseJobProgress(invalid)).toThrow(JobError);
    }
    expect(parseIngestReport(sampleReport)).toEqual(sampleReport);
    for (const invalid of [
      null,
      {},
      { ...sampleReport, total: -1 },
      { ...sampleReport, items: [{ path: "a" }] },
      { ...sampleReport, indexVersion: 5 },
    ]) {
      expect(() => parseIngestReport(invalid)).toThrow(JobError);
    }
  });
});

describe("worker-core executeIngestJob", () => {
  function input(
    overrides: Partial<ExecuteIngestJobInput> & Pick<ExecuteIngestJobInput, "engine">,
  ) {
    const progress: JobProgress[] = [];
    const errors: Error[] = [];
    return {
      progress,
      errors,
      jobId: "job-1",
      jobName: INGEST_JOB_NAME,
      rawData: { version: 1, paths: ["/tmp/a.pdf"], force: false },
      signal: new AbortController().signal,
      onProgress: (p: JobProgress) => progress.push(p),
      onError: (e: Error) => errors.push(e),
      ...overrides,
    };
  }

  it("runs the engine and emits progress snapshots", async () => {
    const captured: Array<{ inputs: IngestInput[]; force?: boolean; signalInstance: boolean }> = [];
    const options = input({
      engine: {
        addDocuments: async (inputs, opts) => {
          captured.push({
            inputs,
            force: opts.force,
            signalInstance: opts.signal instanceof AbortSignal,
          });
          opts.progress?.({ type: "discover", total: 1 });
          opts.progress?.({
            type: "file",
            path: inputs[0]?.sourceKey ?? "",
            status: "started",
            stage: "parse",
          });
          opts.progress?.({
            type: "file",
            path: inputs[0]?.sourceKey ?? "",
            status: "done",
            documentId: "doc-1",
          });
          return sampleReport;
        },
      },
    });
    const result = await executeIngestJob(options);
    expect(result.status).toBe("completed");
    if (result.status !== "completed") throw new Error("expected completed");
    expect(result.report).toEqual(sampleReport);
    expect(result.finalProgress).toMatchObject({
      stage: "completed",
      completed: 1,
      total: 1,
      percent: 100,
    });
    expect(captured).toEqual([
      {
        inputs: [
          {
            sourceKey: "/tmp/a.pdf",
            readPath: "/tmp/a.pdf",
            filename: "a.pdf",
            metadata: {},
            staged: false,
          },
        ],
        force: false,
        signalInstance: true,
      },
    ]);
    expect(options.progress[0]?.stage).toBe("queued");
    expect(options.progress.at(-1)?.stage).toBe("completed");
  });

  it("rejects invalid job names and data without calling the engine", async () => {
    let called = 0;
    const engine = {
      addDocuments: async () => {
        called += 1;
        return sampleReport;
      },
    };
    const badName = await executeIngestJob(input({ jobName: "other", engine }));
    expect(badName).toMatchObject({
      status: "failed",
      cancelled: false,
      retryable: false,
    });
    if (badName.status !== "failed") throw new Error("expected failure");
    expect(badName.failedReason).toContain("invalid_job_name");

    const badData = await executeIngestJob(input({ rawData: { version: 2 }, engine }));
    expect(badData).toMatchObject({ status: "failed", retryable: false });
    if (badData.status !== "failed") throw new Error("expected failure");
    expect(badData.failedReason).toContain("invalid_job_data");
    expect(called).toBe(0);
  });

  it("classifies retryable vs permanent errors and formats reasons", async () => {
    const cases: Array<{ error: unknown; retryable: boolean; fragment: string }> = [
      {
        error: new ConfigError("bad config"),
        retryable: false,
        fragment: "ConfigError[invalid_config]",
      },
      {
        error: new InvalidArgumentError("bad arg"),
        retryable: false,
        fragment: "InvalidArgumentError[invalid_argument]",
      },
      {
        error: new StorageError("schema future", { code: "schema_mismatch" }),
        retryable: false,
        fragment: "StorageError[schema_mismatch]",
      },
      { error: new StorageError("busy"), retryable: true, fragment: "StorageError[sqlite_error]" },
      {
        error: new EmbeddingError("retry me", { code: "timeout", retryable: true }),
        retryable: true,
        fragment: "EmbeddingError[timeout]",
      },
      {
        error: new EmbeddingError("permanent", { code: "http_error", retryable: false }),
        retryable: false,
        fragment: "EmbeddingError[http_error]",
      },
      {
        error: new VectorStoreError("down", { code: "unavailable", retryable: true }),
        retryable: true,
        fragment: "VectorStoreError[unavailable]",
      },
      {
        error: new IngestLockedError("locked"),
        retryable: true,
        fragment: "IngestLockedError[ingest_locked]",
      },
      { error: new Error("mystery"), retryable: true, fragment: "Error[error]: mystery" },
    ];
    for (const testCase of cases) {
      const result = await executeIngestJob(
        input({
          engine: {
            addDocuments: async () => {
              throw testCase.error;
            },
          },
        }),
      );
      expect(result).toMatchObject({
        status: "failed",
        cancelled: false,
        retryable: testCase.retryable,
      });
      if (result.status !== "failed") throw new Error("expected failed");
      expect(result.failedReason).toContain(testCase.fragment);
      expect(result.failedReason.length).toBeLessThanOrEqual(500);
    }
    expect(formatJobError(new Error("x".repeat(800))).length).toBe(500);
  });

  it("maps signal abort and IngestCancelledError to non-retryable cancellation with prefix", async () => {
    const controller = new AbortController();
    controller.abort("user requested");
    const aborted = await executeIngestJob(
      input({
        signal: controller.signal,
        engine: {
          addDocuments: async (_paths, opts) => {
            expect(opts.signal?.aborted).toBe(true);
            throw new EmbeddingError("aborted", { code: "aborted", retryable: false });
          },
        },
      }),
    );
    expect(aborted).toMatchObject({
      status: "failed",
      cancelled: true,
      retryable: false,
    });
    if (aborted.status !== "failed") throw new Error("expected failed");
    expect(aborted.failedReason).toBe(`${CANCEL_REASON_PREFIX}user requested`);

    const cancelled = await executeIngestJob(
      input({
        engine: {
          addDocuments: async () => {
            throw new IngestCancelledError("cancelled", { cause: "custom reason" });
          },
        },
      }),
    );
    expect(cancelled).toMatchObject({
      status: "failed",
      cancelled: true,
      retryable: false,
    });
    if (cancelled.status !== "failed") throw new Error("expected failed");
    expect(cancelled.failedReason).toBe(`${CANCEL_REASON_PREFIX}custom reason`);
  });

  it("isolates a throwing onError callback while processing progress failures", async () => {
    const options = input({
      onProgress: () => {
        throw new Error("progress sink failed");
      },
      onError: () => {
        throw new Error("error handler failed");
      },
      engine: {
        addDocuments: async () => sampleReport,
      },
    });
    const originalWrite = process.stderr.write.bind(process.stderr);
    const chunks: string[] = [];
    process.stderr.write = ((chunk: string | Uint8Array): boolean => {
      chunks.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8"));
      return true;
    }) as typeof process.stderr.write;
    try {
      const result = await executeIngestJob(options);
      expect(result.status).toBe("completed");
    } finally {
      process.stderr.write = originalWrite;
    }
    expect(chunks.join("")).toContain("progress sink failed");
    expect(chunks.join("")).toContain("error handler failed");
  });

  it("reports progress callback failures through onError without aborting the job", async () => {
    const options = input({
      onProgress: () => {
        throw new Error("progress sink failed");
      },
      engine: {
        addDocuments: async () => sampleReport,
      },
    });
    const result = await executeIngestJob(options);
    expect(result.status).toBe("completed");
    expect(options.errors.some((error) => error.message === "progress sink failed")).toBe(true);
  });
});

describe("sqlite queue logger isolation", () => {
  it("keeps the internal worker alive when an injected LogSink throws", async () => {
    const tempDir = mkdtempSync(path.join(os.tmpdir(), "ayaka-queue-log-sink-"));
    const db = openDatabase(path.join(tempDir, "ayaka.sqlite3"));
    const queueConfig: ResolvedQueueConfig = {
      attempts: 3,
      backoffDelayMs: 1000,
      lockDurationMs: 30000,
      stalledIntervalMs: 30000,
      maxStalledCount: 1,
      keepCompleted: 10,
      keepFailed: 10,
      pollIntervalMs: 10,
      cancelPollIntervalMs: 10,
    };
    const backend = new SqliteQueueBackend({
      db,
      queueConfig,
      now: () => 1000,
      engine: {
        addDocuments: async () => sampleReport,
      },
      logger: () => {
        throw new Error("injected log sink failed");
      },
    });
    try {
      await backend.ensureWorkerStarted();
      db.close();
      await new Promise((resolve) => setTimeout(resolve, 40));
      await expect(backend.close()).resolves.toBeUndefined();
    } finally {
      if (db.open) db.close();
      rmSync(tempDir, { recursive: true, force: true });
    }
  });
});
