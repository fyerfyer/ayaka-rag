import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { JobProgress } from "../../../src/contracts/jobs.js";
import { FakeParser } from "../../fakes/fake-parser.js";
import {
  createSqliteQueueHarness,
  FlakyVectorStore,
  textResult,
  waitUntil,
} from "./sqlite-queue-helpers.js";

const harness = createSqliteQueueHarness();
const { writeFile, openRag, readJob, gatedParserResult } = harness;

let parser: FakeParser;
let vectorStore: FlakyVectorStore;

describe("internal SQLite durable queue end-to-end (automatic worker)", () => {
  beforeEach(async () => {
    const ctx = await harness.setup();
    parser = ctx.parser;
    vectorStore = ctx.vectorStore;
  });

  afterEach(async () => await harness.cleanup());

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
    harness.removeRag(first);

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
    harness.removeRag(first);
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
});
