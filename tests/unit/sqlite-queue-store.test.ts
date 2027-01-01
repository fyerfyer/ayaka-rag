import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { IngestReport, JobProgress } from "../../src/contracts/jobs.js";
import { STALLED_FATAL_REASON } from "../../src/queue/constants.js";
import {
  cancelJob,
  claimNextJob,
  completeJob,
  enqueueJob,
  failJob,
  getJob,
  readCancelRequest,
  recoverStalled,
  renewLease,
  retryJob,
  updateJobProgress,
} from "../../src/queue/sqlite/index.js";
import { type Db, openDatabase } from "../../src/storage/sqlite.js";

const retention = { keepCompleted: 10, keepFailed: 10 };
const progress: JobProgress = { stage: "queued", completed: 0, total: 0, percent: 0 };
const report: IngestReport = {
  total: 0,
  ingested: 0,
  skipped: 0,
  failed: 0,
  items: [],
  indexVersion: null,
};

describe("sqlite queue store", () => {
  let tempDir: string;
  let dbPath: string;
  let db: Db;
  let db2: Db;

  beforeEach(() => {
    tempDir = mkdtempSync(path.join(os.tmpdir(), "ayaka-queue-store-"));
    dbPath = path.join(tempDir, "kb", "ayaka.sqlite3");
    db = openDatabase(dbPath);
    db2 = openDatabase(dbPath);
  });

  afterEach(() => {
    if (db.open) db.close();
    if (db2.open) db2.close();
    rmSync(tempDir, { recursive: true, force: true });
  });

  function enqueue(
    id: string,
    options: { maxAttempts?: number; backoffDelayMs?: number; now?: number } = {},
  ) {
    return enqueueJob(
      db,
      {
        id,
        name: "ingest",
        dataJson: JSON.stringify({ version: 1, paths: [`/tmp/${id}.pdf`], force: false }),
        maxAttempts: options.maxAttempts ?? 3,
        backoffDelayMs: options.backoffDelayMs ?? 1000,
        now: options.now ?? 1_000,
      },
      retention,
    );
  }

  function claim(owner: string, now: number, lockDurationMs = 500) {
    return claimNextJob(db, { owner, now, lockDurationMs, maxStalledCount: 1 }, retention);
  }

  it("persists jobs, deduplicates by id, and exposes lease/claim metadata", () => {
    const first = enqueue("job-1");
    expect(first.created).toBe(true);
    expect(first.row).toMatchObject({
      id: "job-1",
      state: "waiting",
      attempts: 0,
      maxAttempts: 3,
      backoffDelayMs: 1000,
      runAt: 1_000,
      cancelled: false,
      stalledCount: 0,
    });
    const duplicate = enqueue("job-1");
    expect(duplicate.created).toBe(false);
    expect(duplicate.row.seq).toBe(first.row.seq);
    expect(getJob(db2, "job-1")?.id).toBe("job-1");
    expect(getJob(db2, "missing")).toBeNull();

    const claimed = claim("owner-a", 2_000);
    expect(claimed.job).toMatchObject({
      id: "job-1",
      state: "active",
      leaseOwner: "owner-a",
      leaseExpiresAt: 2_500,
      startedAt: 2_000,
    });
    expect(readCancelRequest(db, { id: "job-1", owner: "owner-a" })).toEqual({
      exists: true,
      owned: true,
      cancelled: false,
      cancelReason: null,
    });
    expect(readCancelRequest(db, { id: "job-1", owner: "owner-b" }).owned).toBe(false);
    expect(renewLease(db, { id: "job-1", owner: "owner-b", now: 2_100, lockDurationMs: 500 })).toBe(
      false,
    );
    expect(renewLease(db, { id: "job-1", owner: "owner-a", now: 2_100, lockDurationMs: 500 })).toBe(
      true,
    );
    expect(getJob(db, "job-1")?.leaseExpiresAt).toBe(2_600);
  });

  it("allows only one active job across connections (single writer queue)", () => {
    enqueue("job-1");
    enqueue("job-2");
    const claimA = claimNextJob(
      db,
      { owner: "owner-a", now: 2_000, lockDurationMs: 500, maxStalledCount: 1 },
      retention,
    );
    const claimB = claimNextJob(
      db2,
      { owner: "owner-b", now: 2_000, lockDurationMs: 500, maxStalledCount: 1 },
      retention,
    );
    expect(claimA.job?.id).toBe("job-1");
    expect(claimB.job).toBeNull();

    const completed = completeJob(
      db,
      { id: "job-1", owner: "owner-a", result: report, progress, now: 2_100 },
      retention,
    );
    expect(completed).toBe(true);
    const claimB2 = claimNextJob(
      db2,
      { owner: "owner-b", now: 2_100, lockDurationMs: 500, maxStalledCount: 1 },
      retention,
    );
    expect(claimB2.job?.id).toBe("job-2");
    expect(
      completeJob(
        db2,
        { id: "job-2", owner: "owner-a", result: report, progress, now: 2_200 },
        retention,
      ),
    ).toBe(false);
    expect(
      completeJob(
        db2,
        { id: "job-2", owner: "owner-b", result: report, progress, now: 2_200 },
        retention,
      ),
    ).toBe(true);
  });

  it("retries with exponential backoff and fails permanently after max attempts", () => {
    enqueue("job-1", { maxAttempts: 3, backoffDelayMs: 100 });
    claim("owner-a", 1_000);
    const firstFail = failJob(
      db,
      {
        id: "job-1",
        owner: "owner-a",
        cancelled: false,
        retryable: true,
        failedReason: "EmbeddingError[timeout]: retry me",
        progress,
        now: 1_000,
      },
      retention,
    );
    expect(firstFail).toEqual({ transition: "retrying", attempts: 1, runAt: 1_100 });
    expect(getJob(db, "job-1")).toMatchObject({ state: "delayed", attempts: 1, runAt: 1_100 });
    expect(claim("owner-b", 1_050).job).toBeNull();
    expect(claim("owner-b", 1_100).job?.id).toBe("job-1");

    const secondFail = failJob(
      db,
      {
        id: "job-1",
        owner: "owner-b",
        cancelled: false,
        retryable: true,
        failedReason: "EmbeddingError[timeout]: retry me",
        progress,
        now: 1_100,
      },
      retention,
    );
    expect(secondFail).toEqual({ transition: "retrying", attempts: 2, runAt: 1_300 });
    expect(claim("owner-c", 1_300).job?.id).toBe("job-1");
    const finalFail = failJob(
      db,
      {
        id: "job-1",
        owner: "owner-c",
        cancelled: false,
        retryable: true,
        failedReason: "EmbeddingError[timeout]: still failing",
        progress,
        now: 1_300,
      },
      retention,
    );
    expect(finalFail).toEqual({ transition: "failed", attempts: 3 });
    expect(getJob(db, "job-1")).toMatchObject({
      state: "failed",
      attempts: 3,
      failedReason: "EmbeddingError[timeout]: still failing",
      cancelled: false,
    });
  });

  it("fails immediately on permanent or cancelled errors", () => {
    enqueue("job-1", { maxAttempts: 3, backoffDelayMs: 100 });
    enqueue("job-2", { maxAttempts: 3, backoffDelayMs: 100 });
    claim("owner-a", 1_000);
    const permanent = failJob(
      db,
      {
        id: "job-1",
        owner: "owner-a",
        cancelled: false,
        retryable: false,
        failedReason: "ConfigError[invalid_config]: bad",
        progress,
        now: 1_000,
      },
      retention,
    );
    expect(permanent).toEqual({ transition: "failed", attempts: 1 });

    claim("owner-a", 1_000);
    const cancelled = failJob(
      db,
      {
        id: "job-2",
        owner: "owner-a",
        cancelled: true,
        cancelReason: "user stop",
        retryable: true,
        failedReason: "AyakaJobCancelled: user stop",
        progress,
        now: 1_000,
      },
      retention,
    );
    expect(cancelled).toEqual({ transition: "failed", attempts: 1 });
    expect(getJob(db, "job-2")).toMatchObject({
      state: "failed",
      cancelled: true,
      cancelReason: "user stop",
      failedReason: "AyakaJobCancelled: user stop",
    });
  });

  it("recovers expired leases via stalled counter and fails past maxStalledCount", () => {
    enqueue("job-1");
    claim("owner-a", 1_000, 100);
    const recovered = recoverStalled(db, { now: 1_100, maxStalledCount: 1 }, retention);
    expect(recovered).toEqual({ requeued: ["job-1"], failed: [] });
    expect(getJob(db, "job-1")).toMatchObject({
      state: "waiting",
      stalledCount: 1,
      leaseOwner: null,
      leaseExpiresAt: null,
      runAt: 1_100,
    });

    const claims = claim("owner-b", 1_100, 100);
    expect(claims.job?.id).toBe("job-1");
    expect(claims.recovered).toEqual({ requeued: [], failed: [] });
    const failed = recoverStalled(db, { now: 1_200, maxStalledCount: 1 }, retention);
    expect(failed).toEqual({ requeued: [], failed: ["job-1"] });
    expect(getJob(db, "job-1")).toMatchObject({
      state: "failed",
      stalledCount: 2,
      failedReason: STALLED_FATAL_REASON,
      cancelled: false,
    });
  });

  it("reclaims expired leases during claimNextJob before reporting the active job", () => {
    enqueue("job-1");
    enqueue("job-2");
    claim("owner-a", 1_000, 100);
    const next = claimNextJob(
      db2,
      { owner: "owner-b", now: 1_200, lockDurationMs: 100, maxStalledCount: 2 },
      retention,
    );
    expect(next.recovered).toEqual({ requeued: ["job-1"], failed: [] });
    expect(next.job?.id).toBe("job-1");
    expect(next.job?.leaseOwner).toBe("owner-b");
  });

  it("cancels waiting jobs, requests active cancellation, and updates progress", () => {
    enqueue("job-1");
    enqueue("job-2");
    const removed = cancelJob(db, { id: "job-1", reason: "stop now", now: 1_100 }, retention);
    expect(removed).toBe("removed");
    expect(getJob(db, "job-1")).toMatchObject({
      state: "failed",
      cancelled: true,
      cancelReason: "stop now",
      failedReason: "AyakaJobCancelled: stop now",
      finishedAt: 1_100,
    });
    expect(cancelJob(db, { id: "job-1", reason: "again", now: 1_200 }, retention)).toBe(
      "already_finished",
    );
    expect(cancelJob(db, { id: "missing", reason: "again", now: 1_200 }, retention)).toBe(
      "already_finished",
    );

    claim("owner-a", 1_200);
    expect(updateJobProgress(db, { id: "job-2", owner: "owner-a", progress })).toBe(true);
    const activeProgress: JobProgress = {
      stage: "parse",
      completed: 0,
      total: 1,
      percent: 0,
      currentPath: "/tmp/a.pdf",
    };
    expect(updateJobProgress(db, { id: "job-2", owner: "owner-a", progress: activeProgress })).toBe(
      true,
    );
    expect(updateJobProgress(db, { id: "job-2", owner: "owner-b", progress })).toBe(false);
    expect(getJob(db, "job-2")?.progressJson).toBe(JSON.stringify(activeProgress));

    expect(cancelJob(db, { id: "job-2", reason: "stop active", now: 1_300 }, retention)).toBe(
      "requested",
    );
    expect(readCancelRequest(db, { id: "job-2", owner: "owner-a" })).toMatchObject({
      owned: true,
      cancelled: true,
      cancelReason: "stop active",
    });
  });

  it("terminalizes an active cancellation request even when a retryable failure races in", () => {
    enqueue("job-1", { maxAttempts: 3, backoffDelayMs: 100 });
    claim("owner-a", 1_000);
    expect(cancelJob(db, { id: "job-1", reason: "stop race", now: 1_050 }, retention)).toBe(
      "requested",
    );
    const transition = failJob(
      db,
      {
        id: "job-1",
        owner: "owner-a",
        cancelled: false,
        retryable: true,
        failedReason: "EmbeddingError[timeout]: retry later",
        progress,
        now: 1_100,
      },
      retention,
    );
    expect(transition).toEqual({ transition: "failed", attempts: 1 });
    expect(getJob(db, "job-1")).toMatchObject({
      state: "failed",
      attempts: 1,
      cancelled: true,
      cancelReason: "stop race",
      failedReason: "AyakaJobCancelled: stop race",
      leaseOwner: null,
      leaseExpiresAt: null,
    });
  });

  it("completes active jobs over pending cancellation requests and clears cancellation markers", () => {
    enqueue("job-1");
    const claimed = claim("owner-a", 1_000);
    expect(claimed.job?.id).toBe("job-1");
    expect(cancelJob(db, { id: "job-1", reason: "stop race", now: 1_050 }, retention)).toBe(
      "requested",
    );
    expect(
      completeJob(
        db,
        { id: "job-1", owner: "owner-a", result: report, progress, now: 1_100 },
        retention,
      ),
    ).toBe(true);
    expect(getJob(db, "job-1")).toMatchObject({
      state: "completed",
      cancelled: false,
      cancelReason: null,
      failedReason: null,
      leaseOwner: null,
      leaseExpiresAt: null,
      finishedAt: 1_100,
      resultJson: JSON.stringify(report),
      progressJson: JSON.stringify(progress),
    });
  });

  it("retries failed jobs by resetting state and clearing cancellation markers", () => {
    enqueue("job-1", { maxAttempts: 3, backoffDelayMs: 100 });
    const claimed = claim("owner-a", 1_000);
    expect(claimed.job?.id).toBe("job-1");
    updateJobProgress(db, { id: "job-1", owner: "owner-a", progress });
    failJob(
      db,
      {
        id: "job-1",
        owner: "owner-a",
        cancelled: true,
        cancelReason: "stop",
        retryable: false,
        failedReason: "AyakaJobCancelled: stop",
        progress,
        now: 1_000,
      },
      retention,
    );
    expect(retryJob(db, { id: "job-1", now: 2_000 })).toBe("requeued");
    expect(getJob(db, "job-1")).toMatchObject({
      state: "waiting",
      attempts: 0,
      stalledCount: 0,
      cancelled: false,
      cancelReason: null,
      failedReason: null,
      resultJson: null,
      progressJson: null,
      startedAt: null,
      finishedAt: null,
      runAt: 2_000,
      leaseOwner: null,
      leaseExpiresAt: null,
    });
    expect(retryJob(db, { id: "job-1", now: 2_100 })).toBe("not_failed");
    expect(retryJob(db, { id: "missing", now: 2_100 })).toBe("not_failed");
  });

  it("prunes completed and failed jobs according to retention", () => {
    const smallRetention = { keepCompleted: 2, keepFailed: 1 };
    for (const id of ["done-1", "done-2", "done-3"]) {
      enqueueJob(
        db,
        {
          id,
          name: "ingest",
          dataJson: JSON.stringify({ version: 1, paths: [], force: false }),
          maxAttempts: 1,
          backoffDelayMs: 0,
          now: 1_000,
        },
        smallRetention,
      );
      claimNextJob(
        db,
        { owner: "owner", now: 1_100, lockDurationMs: 500, maxStalledCount: 1 },
        smallRetention,
      );
      expect(
        completeJob(
          db,
          { id, owner: "owner", result: report, progress, now: 1_200 },
          smallRetention,
        ),
      ).toBe(true);
    }
    expect(getJob(db, "done-1")).toBeNull();
    expect(getJob(db, "done-2")).not.toBeNull();
    expect(getJob(db, "done-3")).not.toBeNull();

    for (const id of ["fail-1", "fail-2"]) {
      enqueueJob(
        db,
        {
          id,
          name: "ingest",
          dataJson: JSON.stringify({ version: 1, paths: [], force: false }),
          maxAttempts: 1,
          backoffDelayMs: 0,
          now: 2_000,
        },
        smallRetention,
      );
      claimNextJob(
        db,
        { owner: "owner", now: 2_100, lockDurationMs: 500, maxStalledCount: 1 },
        smallRetention,
      );
      failJob(
        db,
        {
          id,
          owner: "owner",
          cancelled: false,
          retryable: false,
          failedReason: "failed",
          progress,
          now: 2_200,
        },
        smallRetention,
      );
    }
    expect(getJob(db, "fail-1")).toBeNull();
    expect(getJob(db, "fail-2")).not.toBeNull();
  });
});
