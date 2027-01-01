import { existsSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { AyakaRagError, JobError, RagLockedError } from "../../../src/errors.js";
import { INGEST_JOB_NAME } from "../../../src/queue/constants.js";
import { autoJobId } from "../../../src/queue/job-data.js";
import { enqueueJob } from "../../../src/queue/sqlite/index.js";
import { openDatabase } from "../../../src/storage/sqlite.js";
import { FakeParser } from "../../fakes/fake-parser.js";
import {
  createSqliteQueueHarness,
  expectError,
  FlakyVectorStore,
  textResult,
  waitUntil,
} from "./sqlite-queue-helpers.js";

const harness = createSqliteQueueHarness();
const { writeFile, openRag, readJob, gatedParserResult } = harness;

let dataDir: string;
let dbPath: string;
let parser: FakeParser;

describe("internal SQLite durable queue end-to-end (automatic worker)", () => {
  beforeEach(async () => {
    const ctx = await harness.setup();
    dataDir = ctx.dataDir;
    dbPath = ctx.dbPath;
    parser = ctx.parser;
  });

  afterEach(async () => await harness.cleanup());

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
    harness.removeRag(first);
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
    harness.removeRag(rag);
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
    harness.removeRag(rag);
    await expect(rag.close()).resolves.toBeUndefined();
    await expectError(handleA.snapshot(), AyakaRagError, "closed");
    expect(readJob(handleA.id)?.state).toBe("completed");
    expect(readJob(handleB.id)?.state).toBe("waiting");
  });

  it("consumes legacy v1 job data with paths and persists the resulting document", async () => {
    const file = writeFile("legacy-v1.pdf", "legacy v1 bytes");
    const init = await openRag();
    await init.close();
    harness.removeRag(init);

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
