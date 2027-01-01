import { existsSync } from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Rag } from "../../../src/client.js";
import { AyakaRagError, InvalidArgumentError } from "../../../src/errors.js";
import type { FakeEmbeddingServer } from "../../fakes/fake-embedding-server.js";
import type { FakeParser } from "../../fakes/fake-parser.js";
import type { FakeVectorStore } from "../../fakes/fake-vector-store.js";
import { createRagFacadeHarness, expectError } from "./rag-facade-helpers.js";

const harness = createRagFacadeHarness();
const { openRag, baseConfig, submitAndWait, writeDoc } = harness;

let tempDir: string;
let server: FakeEmbeddingServer;
let parser: FakeParser;
let vectorStore: FakeVectorStore;

describe("Rag facade", () => {
  beforeEach(async () => {
    const ctx = await harness.setup();
    tempDir = ctx.tempDir;
    server = ctx.server;
    parser = ctx.parser;
    vectorStore = ctx.vectorStore;
  });

  afterEach(async () => await harness.cleanup());

  it("drains in-flight searches before closing adapters and rejects searches while closing", async () => {
    const docPath = writeDoc("drain.pdf", "drain-bytes");
    const instance = await openRag(baseConfig());
    await submitAndWait(instance, docPath);

    const originalSearch = vectorStore.search.bind(vectorStore);
    let releaseGate: (() => void) | undefined;
    const gate = new Promise<void>((resolve) => {
      releaseGate = resolve;
    });
    let markStarted: (() => void) | undefined;
    const started = new Promise<void>((resolve) => {
      markStarted = resolve;
    });
    vectorStore.search = async (query) => {
      markStarted?.();
      await gate;
      return await originalSearch(query);
    };

    let released = false;
    const searchPromise = instance.search("apples");
    try {
      await started;
      const closePromise = instance.close();
      harness.currentRag = null;
      await expectError(instance.search("apples"), AyakaRagError, "closed");
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(parser.closeCalls).toBe(0);
      expect(vectorStore.calls.close).toBe(0);
      expect(existsSync(path.join(tempDir, "kb", ".rag.lock"))).toBe(true);

      releaseGate?.();
      released = true;
      const [result] = await Promise.all([searchPromise, closePromise]);
      expect(result.hits.length).toBeGreaterThan(0);
      expect(parser.closeCalls).toBe(1);
      expect(vectorStore.calls.close).toBe(1);
      expect(existsSync(path.join(tempDir, "kb", ".rag.lock"))).toBe(false);
    } finally {
      if (!released) releaseGate?.();
    }
  });

  it("drains in-flight status operations before closing resources", async () => {
    const docPath = writeDoc("status-drain.pdf", "status-drain-bytes");
    const instance = await openRag(baseConfig());
    await submitAndWait(instance, docPath);

    const originalCount = vectorStore.count.bind(vectorStore);
    let releaseGate: (() => void) | undefined;
    const gate = new Promise<void>((resolve) => {
      releaseGate = resolve;
    });
    let markStarted: (() => void) | undefined;
    const started = new Promise<void>((resolve) => {
      markStarted = resolve;
    });
    vectorStore.count = async () => {
      markStarted?.();
      await gate;
      return await originalCount();
    };

    let released = false;
    const statusPromise = instance.status();
    try {
      await started;
      const closePromise = instance.close();
      harness.currentRag = null;
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(parser.closeCalls).toBe(0);
      expect(vectorStore.calls.close).toBe(0);
      expect(existsSync(path.join(tempDir, "kb", ".rag.lock"))).toBe(true);

      releaseGate?.();
      released = true;
      const [status] = await Promise.all([statusPromise, closePromise]);
      expect(status.state).toBe("ready");
      expect(parser.closeCalls).toBe(1);
      expect(vectorStore.calls.close).toBe(1);
    } finally {
      if (!released) releaseGate?.();
    }
  });

  it("closes idempotently and rejects operations after close", async () => {
    const instance = await openRag(baseConfig());
    expect((instance as unknown as Record<string, unknown>).startWorker).toBeUndefined();
    await instance.close();
    await instance.close();
    expect(parser.closeCalls).toBe(1);
    expect(vectorStore.calls.close).toBe(1);
    expect(server.requests).toHaveLength(0);

    const docPath = writeDoc("after-close.pdf");
    for (const call of [
      () => instance.submitDocuments(docPath),
      () => instance.search("apples"),
      () => instance.status(),
    ]) {
      const error = await expectError(call(), AyakaRagError, "closed");
      expect(error.message).toContain("closed");
    }
    expect(parser.parseCalls).toHaveLength(0);
    expect(server.requests).toHaveLength(0);
  });

  it("validates JobHandle options and cancel reason through the public handle", async () => {
    const instance = await openRag(baseConfig());
    const handle = await instance.submitDocuments([]);
    await expect(handle.cancel("")).rejects.toBeInstanceOf(InvalidArgumentError);
    await expect(handle.cancel("   ")).rejects.toBeInstanceOf(InvalidArgumentError);
    await expect(handle.wait({ timeoutMs: 0 })).rejects.toBeInstanceOf(InvalidArgumentError);
    await expect(handle.wait({ unknown: true } as never)).rejects.toBeInstanceOf(
      InvalidArgumentError,
    );
    await expect(handle.wait({ timeoutMs: 5000 })).resolves.toMatchObject({
      total: 0,
      ingested: 0,
      skipped: 0,
      failed: 0,
      items: [],
    });
  });

  it("accepts only (config, deps?) at runtime and ignores a third argument", async () => {
    expect(Rag.open).toHaveLength(2);
    const forbiddenOverrides = new Proxy(
      {},
      {
        get() {
          throw new Error("third argument must be ignored");
        },
        ownKeys() {
          throw new Error("third argument must be ignored");
        },
      },
    );
    const instance = await (Rag.open as unknown as (...args: unknown[]) => Promise<Rag>)(
      baseConfig({ dataDir: path.join(tempDir, "kb-third-arg") }),
      { parser, vectorStore },
      forbiddenOverrides,
    );
    harness.currentRag = instance;
    expect((await instance.status()).state).toBe("empty");
  });

  it("rejects JobHandle operations after close with closed error", async () => {
    const instance = await openRag(baseConfig());
    const docPath = writeDoc("handle-before-close.pdf");
    const handle = await instance.submitDocuments(docPath);
    await instance.close();
    harness.currentRag = null;
    for (const call of [
      () => handle.snapshot(),
      () => handle.wait(),
      () => handle.cancel("late"),
      () => handle.retry(),
    ]) {
      const error = await expectError(call(), AyakaRagError, "closed");
      expect(error.message).toContain("closed");
    }
  });
});
