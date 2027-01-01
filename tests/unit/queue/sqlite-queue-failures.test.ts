import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { JobError, ParserError } from "../../../src/errors.js";
import { INGEST_JOB_NAME } from "../../../src/queue/constants.js";
import { autoJobId, buildIngestJobData } from "../../../src/queue/job-data.js";
import { claimNextJob, enqueueJob, getJob } from "../../../src/queue/sqlite/index.js";
import { openDatabase } from "../../../src/storage/sqlite.js";
import type { FakeParser } from "../../fakes/fake-parser.js";
import {
  createSqliteQueueHarness,
  expectError,
  type FlakyVectorStore,
  textResult,
} from "./sqlite-queue-helpers.js";

const harness = createSqliteQueueHarness();
const { writeFile, openRag, readJob, gatedParserResult } = harness;

let tempDir: string;
let dbPath: string;
let parser: FakeParser;
let vectorStore: FlakyVectorStore;

describe("internal SQLite durable queue end-to-end (automatic worker)", () => {
  beforeEach(async () => {
    const ctx = await harness.setup();
    tempDir = ctx.tempDir;
    dbPath = ctx.dbPath;
    parser = ctx.parser;
    vectorStore = ctx.vectorStore;
  });

  afterEach(async () => await harness.cleanup());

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
    harness.removeRag(init);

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
});
