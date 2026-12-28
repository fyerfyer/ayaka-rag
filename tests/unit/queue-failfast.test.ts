import { existsSync, mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Rag } from "../../src/client.js";
import { type RagConfig, resolveConfig } from "../../src/config/index.js";
import { AyakaRagError, ConfigError, InvalidArgumentError } from "../../src/errors.js";
import type { VectorStore } from "../../src/indexing/vectorstores/types.js";
import type { Parser } from "../../src/ingestion/parsers/types.js";

function fakeParser(): Parser {
  return {
    name: "fake-parser",
    supports: () => true,
    fingerprint: async () => "fp",
    parse: async () => {
      throw new Error("parse should not be called");
    },
    close: async () => {},
  };
}

function fakeVectorStore(): VectorStore {
  return {
    name: "fake-vector",
    collection: null,
    ensureCollection: async () => {},
    upsert: async () => {},
    search: async () => [],
    delete: async () => {},
    count: async () => 0,
    close: async () => {},
  };
}

function baseConfig(overrides: Partial<RagConfig> = {}): RagConfig {
  return {
    dataDir: path.join(os.tmpdir(), "ayaka-queue-failfast"),
    embedding: { endpoint: "http://embed.test/v1/embeddings", model: "fake-model" },
    ...overrides,
  };
}

describe("slim SDK configuration and fail-fast behavior", () => {
  let tempDir: string;
  let resolve: (input: RagConfig) => ReturnType<typeof resolveConfig>;

  beforeEach(() => {
    tempDir = mkdtempSync(path.join(os.tmpdir(), "ayaka-queue-failfast-"));
    resolve = (input) =>
      resolveConfig(input, {}, { parser: fakeParser(), vectorStore: fakeVectorStore() });
  });

  afterEach(() => {
    rmSync(tempDir, { recursive: true, force: true });
  });

  it("uses fixed internal queue defaults and strictly rejects queue, redis and ingest.worker config", () => {
    const resolved = resolve({ ...baseConfig(), dataDir: tempDir });
    expect(resolved.queue).toEqual({
      attempts: 3,
      backoffDelayMs: 1000,
      lockDurationMs: 30000,
      stalledIntervalMs: 30000,
      maxStalledCount: 1,
      keepCompleted: 1000,
      keepFailed: 1000,
      pollIntervalMs: 500,
      cancelPollIntervalMs: 500,
    });
    expect("redis" in resolved).toBe(false);

    for (const invalidConfig of [
      { ...baseConfig(), dataDir: tempDir, queue: {} },
      { ...baseConfig(), dataDir: tempDir, queue: { driver: "sqlite" } },
      { ...baseConfig(), dataDir: tempDir, queue: { attempts: 1 } },
      { ...baseConfig(), dataDir: tempDir, redis: { url: "redis://127.0.0.1:6379" } },
      { ...baseConfig(), dataDir: tempDir, ingest: { parseConcurrency: 2, worker: "auto" } },
      { ...baseConfig(), dataDir: tempDir, ingest: { worker: { onError: "x" } } },
    ]) {
      try {
        resolve(invalidConfig as unknown as RagConfig);
        throw new Error("expected ConfigError");
      } catch (error) {
        expect(error).toBeInstanceOf(ConfigError);
        expect((error as ConfigError).code).toBe("invalid_config");
      }
    }

    const valid = resolve({
      ...baseConfig(),
      dataDir: tempDir,
      ingest: { parseConcurrency: 3, upsertBatchSize: 64 },
    });
    expect(valid.ingest).toEqual({ parseConcurrency: 3, upsertBatchSize: 64 });
  });

  it("fails Rag.open before creating dataDir or lock when removed config fields are passed", async () => {
    const deps = { parser: fakeParser(), vectorStore: fakeVectorStore() };
    const kbDir = path.join(tempDir, "kb-invalid");
    for (const invalidConfig of [
      { ...baseConfig({ dataDir: kbDir }), queue: { driver: "sqlite" } },
      { ...baseConfig({ dataDir: kbDir }), redis: { url: "redis://127.0.0.1:6379" } },
      { ...baseConfig({ dataDir: kbDir }), ingest: { worker: "auto" } },
    ]) {
      await expect(Rag.open(invalidConfig as unknown as RagConfig, deps)).rejects.toMatchObject({
        name: "ConfigError",
        code: "invalid_config",
      });
      expect(existsSync(kbDir)).toBe(false);
      expect(existsSync(path.join(kbDir, ".rag.lock"))).toBe(false);
    }
  });

  it("opens the slim SDK, rejects removed options/methods, and fails closed after close", async () => {
    const rag = await Rag.open(baseConfig({ dataDir: tempDir }), {
      parser: fakeParser(),
      vectorStore: fakeVectorStore(),
    });
    try {
      const status = await rag.status();
      expect(status.state).toBe("empty");
      expect((rag as unknown as Record<string, unknown>).addDocuments).toBeUndefined();
      expect((rag as unknown as Record<string, unknown>).startWorker).toBeUndefined();
      expect(existsSync(path.join(tempDir, ".rag.lock"))).toBe(true);
      expect(existsSync(path.join(tempDir, ".ingest.lock"))).toBe(false);
      await expect(rag.submitDocuments("")).rejects.toBeInstanceOf(InvalidArgumentError);
      await expect(rag.submitDocuments([], { unknown: true } as never)).rejects.toBeInstanceOf(
        InvalidArgumentError,
      );
      await expect(rag.submitDocuments([], { jobId: "1bad" } as never)).rejects.toBeInstanceOf(
        InvalidArgumentError,
      );
      await expect(rag.submitDocuments([], { jobId: "job-1" } as never)).rejects.toBeInstanceOf(
        InvalidArgumentError,
      );
    } finally {
      await rag.close();
    }
    expect(existsSync(path.join(tempDir, ".rag.lock"))).toBe(false);
    for (const call of [
      () => rag.submitDocuments([]),
      () => rag.search("query"),
      () => rag.status(),
    ]) {
      try {
        await call();
        throw new Error("expected closed error");
      } catch (error) {
        expect(error).toBeInstanceOf(AyakaRagError);
        expect((error as AyakaRagError).code).toBe("closed");
      }
    }
  });
});
