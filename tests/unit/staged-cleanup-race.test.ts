import { existsSync, mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { resolveQueueConfig } from "../../src/config/index.js";
import type { IngestReport } from "../../src/contracts/jobs.js";
import type { IngestInput } from "../../src/ingestion/inputs.js";
import { SqliteQueueBackend } from "../../src/queue/sqlite/index.js";
import type { IngestEngineLike } from "../../src/queue/worker-core.js";
import { ArtifactStore } from "../../src/storage/artifacts.js";
import { type Db, openDatabase } from "../../src/storage/sqlite.js";

interface Deferred<T = void> {
  promise: Promise<T>;
  resolve: (value: T | PromiseLike<T>) => void;
}

function deferred<T = void>(): Deferred<T> {
  let resolve!: (value: T | PromiseLike<T>) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

function reportFor(inputs: readonly IngestInput[]): IngestReport {
  return {
    total: inputs.length,
    ingested: inputs.length,
    skipped: 0,
    failed: 0,
    items: inputs.map((input) => ({ path: input.sourceKey, status: "ingested" })),
    indexVersion: "index-race",
  };
}

describe("staged cleanup lease race", () => {
  let tempDir: string;
  let dataDir: string;
  let db: Db;
  let secondDb: Db;
  let artifacts: ArtifactStore;

  beforeEach(() => {
    tempDir = mkdtempSync(path.join(os.tmpdir(), "ayaka-rag-staged-race-"));
    dataDir = path.join(tempDir, "kb");
    db = openDatabase(path.join(dataDir, "ayaka.sqlite3"));
    secondDb = openDatabase(path.join(dataDir, "ayaka.sqlite3"));
    artifacts = new ArtifactStore(dataDir);
  });

  afterEach(() => {
    if (db.open) db.close();
    if (secondDb.open) secondDb.close();
    rmSync(tempDir, { recursive: true, force: true });
  });

  function stagedEntry(filename: string, content: string): IngestInput {
    const stagedPath = artifacts.stageSubmission(filename, new TextEncoder().encode(content));
    return {
      sourceKey: `memory:${filename}`,
      readPath: stagedPath,
      filename,
      mimeType: "application/pdf",
      metadata: {},
      staged: true,
    };
  }

  function queueConfig() {
    // Long heartbeat/cancel/stalled intervals keep this deterministic test free of timer races.
    return resolveQueueConfig({
      pollIntervalMs: 10,
      cancelPollIntervalMs: 60_000,
      backoffDelayMs: 10,
      lockDurationMs: 60_000,
      stalledIntervalMs: 60_000,
      maxStalledCount: 1,
      attempts: 3,
      keepCompleted: 10,
      keepFailed: 10,
    });
  }

  it("does not clean staged inputs when completion persistence loses the lease, then cleans after a retry succeeds", async () => {
    const entry = stagedEntry("race.pdf", "race payload");
    const firstGate = deferred();
    const firstStarted = deferred();
    const secondGate = deferred();
    const secondStarted = deferred();
    let attempts = 0;
    let firstAttemptReturning = false;
    let leaseLossInjected = false;
    let jobId = "";
    const cleanupCalls: IngestInput[][] = [];
    const engine: IngestEngineLike = {
      async addDocuments(inputs) {
        attempts += 1;
        if (attempts === 1) {
          firstStarted.resolve();
          await firstGate.promise;
          firstAttemptReturning = true;
        } else {
          secondStarted.resolve();
          await secondGate.promise;
        }
        return reportFor(inputs);
      },
      cleanupStagedInputs(inputs) {
        cleanupCalls.push([...inputs]);
        for (const input of inputs) {
          if (input.staged) artifacts.removeStagedSubmission(input.readPath);
        }
      },
    };
    const queue = new SqliteQueueBackend({
      db,
      queueConfig: queueConfig(),
      engine,
      logger: () => {},
      now: () => {
        if (firstAttemptReturning && !leaseLossInjected) {
          leaseLossInjected = true;
          // Simulate another worker/process requeueing the job after the last progress write,
          // immediately before this attempt persists its completed state.
          secondDb
            .prepare(
              `UPDATE ingest_jobs
               SET state = 'waiting', lease_owner = NULL, lease_expires_at = NULL, run_at = ?,
                   cancelled = 0, cancel_reason = NULL
               WHERE id = ?`,
            )
            .run(Date.now(), jobId);
        }
        return Date.now();
      },
    });
    try {
      const submitted = await queue.submit({ entries: [entry], force: false });
      jobId = submitted.id;
      await queue.ensureWorkerStarted();
      await firstStarted.promise;
      firstGate.resolve();
      await secondStarted.promise;
      expect(leaseLossInjected).toBe(true);
      expect(cleanupCalls).toHaveLength(0);
      expect(existsSync(entry.readPath)).toBe(true);

      secondGate.resolve();
      const report = await queue.wait(jobId, { timeoutMs: 5000 });
      expect(report).toEqual(reportFor([entry]));
      expect(cleanupCalls).toHaveLength(1);
      expect(cleanupCalls[0]).toEqual([entry]);
      expect(existsSync(entry.readPath)).toBe(false);
    } finally {
      firstGate.resolve();
      secondGate.resolve();
      await queue.close();
    }
  });

  it("does not clean staged inputs when the local attempt detects a lost lease", async () => {
    const entry = stagedEntry("lease-lost.pdf", "lease lost payload");
    const gate = deferred();
    const started = deferred();
    const logs: string[] = [];
    const leaseLostLogged = deferred();
    const cleanupCalls: IngestInput[][] = [];
    const engine: IngestEngineLike = {
      async addDocuments(inputs) {
        started.resolve();
        await gate.promise;
        return reportFor(inputs);
      },
      cleanupStagedInputs(inputs) {
        cleanupCalls.push([...inputs]);
        for (const input of inputs) {
          if (input.staged) artifacts.removeStagedSubmission(input.readPath);
        }
      },
    };
    const queue = new SqliteQueueBackend({
      db,
      queueConfig: queueConfig(),
      engine,
      logger: (entryLog) => {
        logs.push(entryLog.message);
        if (entryLog.message.includes("lease lost")) leaseLostLogged.resolve();
      },
    });
    try {
      const { id } = await queue.submit({ entries: [entry], force: false });
      await queue.ensureWorkerStarted();
      await started.promise;

      secondDb
        .prepare("UPDATE ingest_jobs SET lease_owner = ? WHERE id = ?")
        .run("other-owner", id);
      const outcome = await queue.cancel(id);
      expect(outcome).toBe("requested");
      await leaseLostLogged.promise;
      expect(logs.some((message) => message.includes("lease lost"))).toBe(true);

      gate.resolve();
      await queue.close();
      expect(cleanupCalls).toHaveLength(0);
      expect(existsSync(entry.readPath)).toBe(true);
    } finally {
      gate.resolve();
      if (db.open) await queue.close();
    }
  });
});
