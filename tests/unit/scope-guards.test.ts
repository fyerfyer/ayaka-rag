import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import * as api from "../../src/index.js";

const root = path.resolve(import.meta.dirname, "../..");

function walk(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    const full = path.join(dir, entry);
    if (statSync(full).isDirectory()) {
      out.push(...walk(full));
    } else {
      out.push(full);
    }
  }
  return out;
}

describe("scope guards", () => {
  it("public exports expose the slim SDK API and do not include removed or out-of-scope APIs", () => {
    const indexFile = path.join(root, "src/index.ts");
    const content = readFileSync(indexFile, "utf8");
    for (const forbidden of [
      "asTool",
      "RetrievalTool",
      "ToolSearchResult",
      "buildIndex",
      "ask(",
      "preset",
      "RerankClient",
      "rerankFallback",
      "projectionStats",
      "ResolvedConfig",
      "ResolvedEmbeddingConfig",
      "ResolvedMineruConfig",
      "ResolvedQdrantConfig",
      "AddDocumentsOptions",
      "QueueDriver",
      "QueueConfigInput",
      "RedisConfigInput",
      "StartWorkerOptions",
      "WorkerHandle",
      "startWorker",
      "jobId",
      "queueName",
      "RetrievedChunk",
      "IngestEvent",
      "openRagInternal",
      "JOB_HANDLE_CONSTRUCTION_TOKEN",
    ]) {
      expect(content, `src/index.ts must not contain ${forbidden}`).not.toContain(forbidden);
    }
    expect(content).toContain("IndexRepairReport");
    expect(content).toContain("KBStatusIssue");
    expect(content).toContain("KBStatusIssueCode");
    const modelsSourceForFilters = readFileSync(path.join(root, "src/models.ts"), "utf8");
    expect(modelsSourceForFilters).toContain("chunkTypes?: ChunkType[];");
    expect(modelsSourceForFilters).toContain("excludeChunkTypes?: ChunkType[];");
    expect(modelsSourceForFilters).toContain("issues: KBStatusIssue[];");
    expect(modelsSourceForFilters).not.toContain("issueDetails");
    const lexicalSource = readFileSync(path.join(root, "src/indexing/lexical.ts"), "utf8");
    expect(lexicalSource).not.toContain("evidence-store");
    expect(lexicalSource).not.toContain("EvidenceStore");

    const exported = Object.keys(api);
    const expectedExports = [
      "AyakaRagError",
      "CONTRACT_VERSION",
      "ConfigError",
      "EmbeddingError",
      "IndexNotReadyError",
      "IngestCancelledError",
      "IngestLockedError",
      "InvalidArgumentError",
      "JobError",
      "JobHandle",
      "ParserError",
      "Rag",
      "RagLockedError",
      "RerankError",
      "StorageError",
      "VectorStoreError",
    ].sort();
    expect([...exported].sort()).toEqual(expectedExports);
    expect(api.CONTRACT_VERSION).toBe("4");
    for (const forbiddenKey of [
      "asTool",
      "ask",
      "addDocuments",
      "RetrievalTool",
      "ToolSearchResult",
      "buildIndex",
      "rerank",
      "RerankClient",
      "preset",
    ]) {
      expect(exported).not.toContain(forbiddenKey);
    }
    const prototype = api.Rag.prototype as unknown as Record<string, unknown>;
    expect(typeof api.Rag.open).toBe("function");
    expect(api.Rag.open).toHaveLength(2);
    for (const method of [
      "submitDocuments",
      "listDocuments",
      "getDocument",
      "deleteDocuments",
      "getTable",
      "getMedia",
      "repairIndex",
      "search",
      "status",
      "close",
    ]) {
      expect(typeof prototype[method]).toBe("function");
    }
    for (const forbiddenMethod of ["startWorker", "addDocuments", "asTool", "ask", "buildIndex"]) {
      expect(prototype[forbiddenMethod]).toBeUndefined();
    }
    const jobHandlePrototype = api.JobHandle.prototype as unknown as Record<string, unknown>;
    for (const method of ["snapshot", "wait", "cancel", "retry"]) {
      expect(typeof jobHandlePrototype[method]).toBe("function");
    }
    expect(jobHandlePrototype.queueName).toBeUndefined();
    const fakeService = { assertOpen: () => {} };
    const fakeBackend = {
      snapshot: async () => ({}),
      wait: async () => ({}),
      cancel: async () => "requested",
      retry: async () => "requeued",
    };
    const JobHandleCtor = api.JobHandle as unknown as new (...args: unknown[]) => unknown;
    expect(() => new JobHandleCtor(fakeService, fakeBackend, "job-1")).toThrow(
      api.InvalidArgumentError,
    );
    expect(
      () => new JobHandleCtor(Symbol("fake-token"), fakeService, fakeBackend, "job-1"),
    ).toThrow(api.InvalidArgumentError);
    expect("JOB_HANDLE_CONSTRUCTION_TOKEN" in api).toBe(false);
    expect("openRagInternal" in api).toBe(false);
  });

  it("removes external queue backends, worker APIs, CLI and custom queue interfaces", () => {
    for (const removed of [
      "src/cli.ts",
      "src/queue/bullmq-backend.ts",
      "src/queue/redis.ts",
      "src/queue/queue-backend.ts",
      "src/queue/queue-service.ts",
      "src/queue/logging.ts",
      "src/ingestion/parsers/mineru.ts",
      "src/ingestion/normalizer.ts",
      "src/ingestion/normalizer/text.ts",
      "src/ingestion/tables.ts",
    ]) {
      expect(existsSync(path.join(root, removed)), `${removed} must not exist`).toBe(false);
    }
    for (const present of [
      "src/logging.ts",
      "src/media-types.ts",
      "src/ingestion/discovery.ts",
      "src/ingestion/document.ts",
      "src/ingestion/document-processor.ts",
      "src/ingestion/embedding-config.ts",
      "src/ingestion/embedding-vectors.ts",
      "src/ingestion/versioning.ts",
      "src/ingestion/parsers/mineru/index.ts",
      "src/ingestion/normalizer/index.ts",
      "src/ingestion/normalizer/payload-text.ts",
      "src/ingestion/normalizer/title.ts",
      "src/ingestion/tables/index.ts",
      "src/ingestion/tables/header-inference.ts",
      "src/ingestion/tables/header-paths.ts",
    ]) {
      expect(existsSync(path.join(root, present)), `${present} must exist`).toBe(true);
    }
    const mediaTypesSource = readFileSync(path.join(root, "src/media-types.ts"), "utf8");
    expect(mediaTypesSource).not.toMatch(/^\s*import\s/mu);
    const srcFiles = walk(path.join(root, "src"));
    const importRe = /from\s+["'](bullmq|ioredis)["']/g;
    for (const file of srcFiles) {
      const relative = path.relative(root, file).replaceAll("\\", "/");
      const content = readFileSync(file, "utf8");
      for (const match of content.matchAll(importRe)) {
        expect.fail(`${relative} must not import ${match[1]}`);
      }
      for (const forbidden of [
        "IngestQueueBackend",
        "QueueService",
        "QueueDriver",
        "StartWorkerOptions",
        "WorkerHandle",
        "validateJobId",
        "buildBullJobOptions",
      ]) {
        expect(content, `${relative} must not contain ${forbidden}`).not.toContain(forbidden);
      }
    }
    const queueFiles = readdirSync(path.join(root, "src/queue")).sort();
    expect(queueFiles).toEqual([
      "constants.ts",
      "job-data.ts",
      "job-handle.ts",
      "progress.ts",
      "sqlite-backend.ts",
      "sqlite-store.ts",
      "worker-core.ts",
    ]);
    const clientSource = readFileSync(path.join(root, "src/client.ts"), "utf8");
    for (const forbidden of ["startWorker", "WorkerHandle", "QueueService", "jobId"]) {
      expect(clientSource).not.toContain(forbidden);
    }
    const modelsSource = readFileSync(path.join(root, "src/models.ts"), "utf8");
    for (const forbidden of [
      "WorkerHandle",
      "StartWorkerOptions",
      "QueueDriver",
      "jobId",
      "queueName",
      "paused",
      "prioritized",
      "waiting-children",
    ]) {
      expect(modelsSource).not.toContain(forbidden);
    }
    expect(existsSync(path.join(root, "src/config.ts"))).toBe(false);
    for (const configFile of walk(path.join(root, "src/config"))) {
      const configSource = readFileSync(configFile, "utf8");
      for (const forbidden of [
        "QueueConfigInput",
        "RedisConfigInput",
        "ResolvedRedisConfig",
        "driver",
        "queueName",
        "redis",
        "ingest.worker",
      ]) {
        expect(configSource, `${configFile} must not contain ${forbidden}`).not.toContain(
          forbidden,
        );
      }
    }
  });

  it("source tree excludes research/evaluation/integration-wrapper directories", () => {
    const rootEntries = readdirSync(root);
    for (const forbidden of [
      "evaluation",
      "generation",
      "webapp",
      "wiki",
      "agent",
      "eval",
      "configs",
    ]) {
      expect(rootEntries).not.toContain(forbidden);
    }
    const srcEntries = readdirSync(path.join(root, "src"));
    for (const forbidden of ["generation", "evaluation", "webapp", "wiki", "agent", "tool.ts"]) {
      expect(srcEntries).not.toContain(forbidden);
    }
    const packageFiles = walk(path.join(root, "src"));
    expect(packageFiles.some((file) => file.endsWith(".py"))).toBe(false);
    expect(packageFiles.some((file) => file.endsWith("tool.ts"))).toBe(false);
  });
});
