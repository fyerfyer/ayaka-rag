import { existsSync, mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { resolveQueueConfig } from "../../../src/config/index.js";
import { InvalidArgumentError } from "../../../src/errors.js";
import type { IngestInput } from "../../../src/ingestion/inputs.js";
import { enqueueJob, SqliteQueueBackend } from "../../../src/queue/sqlite/index.js";
import { sweepOrphanedStagedInputs } from "../../../src/queue/sqlite/staged-sweep.js";
import type { IngestEngineLike } from "../../../src/queue/worker-core.js";
import { ArtifactStore } from "../../../src/storage/artifacts.js";
import { openDatabase } from "../../../src/storage/sqlite.js";

describe("staged submission orphan sweep", () => {
  let tempDir: string;
  let dataDir: string;
  let artifacts: ArtifactStore;
  let queue: SqliteQueueBackend | null;

  beforeEach(() => {
    tempDir = mkdtempSync(path.join(os.tmpdir(), "ayaka-rag-staged-sweep-"));
    dataDir = path.join(tempDir, "kb");
    artifacts = new ArtifactStore(dataDir);
    queue = null;
  });

  afterEach(async () => {
    if (queue !== null) await queue.close();
    rmSync(tempDir, { recursive: true, force: true });
  });

  function queueConfig() {
    return resolveQueueConfig({
      pollIntervalMs: 10,
      cancelPollIntervalMs: 60_000,
      backoffDelayMs: 10,
      lockDurationMs: 60_000,
      stalledIntervalMs: 60_000,
      maxStalledCount: 1,
      attempts: 1,
      keepCompleted: 10,
      keepFailed: 1,
    });
  }

  function stagedEntry(filename: string, content: string): IngestInput {
    const readPath = artifacts.stageSubmission(filename, new TextEncoder().encode(content));
    return {
      sourceKey: `memory:${filename}`,
      readPath,
      filename,
      mimeType: "application/pdf",
      metadata: {},
      staged: true,
    };
  }

  function createQueue(): SqliteQueueBackend {
    const db = openDatabase(path.join(dataDir, "ayaka.sqlite3"));
    const engine: IngestEngineLike = {
      async addDocuments() {
        throw new InvalidArgumentError("forced failure");
      },
      cleanupStagedInputs(inputs) {
        for (const input of inputs) {
          if (input.staged) artifacts.removeStagedSubmission(input.readPath);
        }
      },
      cleanupOrphanedStagedInputs(referencedReadPaths) {
        artifacts.sweepUnreferencedStagedSubmissions(referencedReadPaths);
      },
    };
    queue = new SqliteQueueBackend({
      db,
      queueConfig: queueConfig(),
      engine,
      logger: () => {},
    });
    return queue;
  }

  it("sweeps leftover staging from completed jobs even before retention prune", async () => {
    const staged = stagedEntry("completed-leftover.pdf", "completed payload");
    const db = openDatabase(path.join(dataDir, "ayaka.sqlite3"));
    const engine: IngestEngineLike = {
      async addDocuments(inputs) {
        return {
          total: inputs.length,
          ingested: inputs.length,
          skipped: 0,
          failed: 0,
          items: inputs.map((input) => ({ path: input.sourceKey, status: "ingested" as const })),
          indexVersion: null,
        };
      },
      // Intentionally omit cleanupStagedInputs to simulate a cleanup failure after completion.
      cleanupOrphanedStagedInputs(referencedReadPaths) {
        artifacts.sweepUnreferencedStagedSubmissions(referencedReadPaths);
      },
    };
    queue = new SqliteQueueBackend({
      db,
      queueConfig: queueConfig(),
      engine,
      logger: () => {},
    });
    const job = await queue.submit({ entries: [staged], force: false });
    await queue.ensureWorkerStarted();
    await queue.wait(job.id, { timeoutMs: 5000 });
    const deadline = Date.now() + 2_000;
    while (existsSync(staged.readPath) && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    expect(existsSync(staged.readPath)).toBe(false);
  });

  it("ignores corrupt job data when sweeping staged orphans", () => {
    const db = openDatabase(path.join(dataDir, "ayaka.sqlite3"));
    try {
      enqueueJob(
        db,
        {
          id: "job-corrupt",
          name: "ingest",
          dataJson: "{not json",
          maxAttempts: 1,
          backoffDelayMs: 0,
          now: 1,
        },
        { keepCompleted: 10, keepFailed: 1 },
      );
      const orphan = stagedEntry("corrupt-orphan.pdf", "orphan payload");
      let capturedReferences: ReadonlySet<string> | undefined;
      sweepOrphanedStagedInputs(db, {
        async addDocuments() {
          throw new Error("unused");
        },
        cleanupOrphanedStagedInputs(referencedReadPaths) {
          capturedReferences = referencedReadPaths;
          artifacts.sweepUnreferencedStagedSubmissions(referencedReadPaths);
        },
      });
      expect(capturedReferences).toBeInstanceOf(Set);
      expect(capturedReferences?.size).toBe(0);
      expect(existsSync(orphan.readPath)).toBe(false);
    } finally {
      db.close();
    }
  });

  it("retains cancelled job staging until retention prunes it, then sweeps it", async () => {
    const backend = createQueue();
    const first = stagedEntry("cancel-first.pdf", "first cancelled payload");
    const firstJob = await backend.submit({ entries: [first], force: false });
    expect(await backend.cancel(firstJob.id)).toBe("removed");
    expect(existsSync(first.readPath)).toBe(true);

    const second = stagedEntry("cancel-second.pdf", "second cancelled payload");
    const secondJob = await backend.submit({ entries: [second], force: false });
    expect(await backend.cancel(secondJob.id)).toBe("removed");
    expect(existsSync(first.readPath)).toBe(false);
    expect(existsSync(second.readPath)).toBe(true);
  });

  it("keeps staged inputs for retained failed jobs and removes them after prune", async () => {
    const backend = createQueue();
    const first = stagedEntry("first.pdf", "first failure payload");
    const firstJob = await backend.submit({ entries: [first], force: false });
    await backend.ensureWorkerStarted();
    await expect(backend.wait(firstJob.id, { timeoutMs: 5000 })).rejects.toMatchObject({
      code: "job_failed",
    });
    expect(existsSync(first.readPath)).toBe(true);

    const second = stagedEntry("second.pdf", "second failure payload");
    const secondJob = await backend.submit({ entries: [second], force: false });
    await expect(backend.wait(secondJob.id, { timeoutMs: 5000 })).rejects.toMatchObject({
      code: "job_failed",
    });
    // keepFailed=1 keeps only the latest failed row; the worker sweep then removes the pruned job's staging.
    const deadline = Date.now() + 2_000;
    while (existsSync(first.readPath) && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    expect(existsSync(first.readPath)).toBe(false);
    expect(existsSync(second.readPath)).toBe(true);
    expect(existsSync(path.dirname(second.readPath))).toBe(true);
  });
});
