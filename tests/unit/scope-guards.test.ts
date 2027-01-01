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
    const retrievalContract = readFileSync(path.join(root, "src/contracts/retrieval.ts"), "utf8");
    expect(retrievalContract).toContain("chunkTypes?: ChunkType[];");
    expect(retrievalContract).toContain("excludeChunkTypes?: ChunkType[];");
    const statusContract = readFileSync(path.join(root, "src/contracts/status.ts"), "utf8");
    expect(statusContract).toContain("issues: KBStatusIssue[];");
    expect(statusContract).not.toContain("issueDetails");
    expect(statusContract).not.toContain("manifest:");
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
    expect(api.CONTRACT_VERSION).toBe("5");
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
      "src/models.ts",
      "src/ingestion/parsers/types.ts",
      "src/indexing/vectorstores/types.ts",
      "src/queue/bullmq-backend.ts",
      "src/queue/redis.ts",
      "src/queue/queue-backend.ts",
      "src/queue/queue-service.ts",
      "src/queue/logging.ts",
      "src/ingestion/parsers/mineru.ts",
      "src/ingestion/normalizer.ts",
      "src/ingestion/normalizer/text.ts",
      "src/ingestion/tables.ts",
      "src/indexing/chunking.ts",
      "src/storage/evidence-store.ts",
    ]) {
      expect(existsSync(path.join(root, removed)), `${removed} must not exist`).toBe(false);
    }
    for (const present of [
      "src/contracts/version.ts",
      "src/contracts/documents.ts",
      "src/contracts/retrieval.ts",
      "src/contracts/jobs.ts",
      "src/contracts/status.ts",
      "src/contracts/config.ts",
      "src/contracts/index.ts",
      "src/adapters.ts",
      "src/domain/versions.ts",
      "src/domain/ids.ts",
      "src/domain/documents.ts",
      "src/domain/chunks.ts",
      "src/domain/manifest.ts",
      "src/domain/ingest.ts",
      "src/retrieval/status.ts",
      "src/ingestion/delete-targets.ts",
      "src/logging.ts",
      "src/media-types.ts",
      "src/ingestion/discovery.ts",
      "src/ingestion/document.ts",
      "src/ingestion/document-processor.ts",
      "src/ingestion/document-upsert.ts",
      "src/ingestion/engine.ts",
      "src/ingestion/engine-parse.ts",
      "src/ingestion/embedding-config.ts",
      "src/ingestion/embedding-vectors.ts",
      "src/ingestion/versioning.ts",
      "src/ingestion/parsers/mineru/index.ts",
      "src/ingestion/parsers/mineru/transport.ts",
      "src/ingestion/parsers/mineru/remote.ts",
      "src/ingestion/normalizer/index.ts",
      "src/ingestion/normalizer/payload-text.ts",
      "src/ingestion/normalizer/title.ts",
      "src/ingestion/tables/index.ts",
      "src/ingestion/tables/header-inference.ts",
      "src/ingestion/tables/header-paths.ts",
      "src/indexing/chunking/index.ts",
      "src/indexing/chunking/hash.ts",
      "src/indexing/chunking/embedding-text.ts",
      "src/indexing/chunking/split.ts",
      "src/indexing/chunking/blocks.ts",
      "src/indexing/chunking/document.ts",
      "src/runtime/open-runtime.ts",
      "src/ingestion/delete-documents.ts",
      "src/storage/evidence/index.ts",
      "src/storage/evidence/store.ts",
      "src/storage/evidence/documents.ts",
      "src/storage/evidence/tables.ts",
      "src/storage/evidence/chunks.ts",
      "src/storage/evidence/stats.ts",
      "src/storage/evidence/commit.ts",
      "src/storage/evidence/delete.ts",
      "src/storage/evidence/types.ts",
      "src/retrieval/table-groups.ts",
      "src/retrieval/result-assembly.ts",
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
      "sqlite",
      "worker-core.ts",
    ]);
    expect(existsSync(path.join(root, "src/queue/sqlite-backend.ts"))).toBe(false);
    expect(existsSync(path.join(root, "src/queue/sqlite-store.ts"))).toBe(false);
    expect(readdirSync(path.join(root, "src/queue/sqlite")).sort()).toEqual([
      "backend.ts",
      "errors.ts",
      "index.ts",
      "job-execution.ts",
      "staged-sweep.ts",
      "store-internals.ts",
      "store.ts",
      "types.ts",
      "wait.ts",
      "worker.ts",
    ]);
    expect(existsSync(path.join(root, "src/indexing/vectorstores/qdrant.ts"))).toBe(false);
    expect(readdirSync(path.join(root, "src/indexing/vectorstores")).sort()).toEqual(["qdrant"]);
    expect(readdirSync(path.join(root, "src/indexing/vectorstores/qdrant")).sort()).toEqual([
      "adapter.ts",
      "errors.ts",
      "filters.ts",
      "index.ts",
      "types.ts",
    ]);
    expect(readdirSync(path.join(root, "src/indexing/chunking")).sort()).toEqual([
      "blocks.ts",
      "document.ts",
      "embedding-text.ts",
      "hash.ts",
      "index.ts",
      "split.ts",
    ]);
    expect(readdirSync(path.join(root, "src/storage/evidence")).sort()).toEqual([
      "chunks.ts",
      "commit.ts",
      "delete.ts",
      "documents.ts",
      "index.ts",
      "stats.ts",
      "store.ts",
      "tables.ts",
      "types.ts",
    ]);
    const oldModuleImportPattern =
      /storage\/evidence-store\.js|queue\/sqlite-(?:backend|store)\.js|indexing\/vectorstores\/qdrant\.js|indexing\/chunking\.js/;
    for (const dir of ["src", "tests", "scripts"]) {
      for (const file of walk(path.join(root, dir))) {
        const relative = path.relative(root, file).replaceAll("\\", "/");
        if (relative === "tests/unit/scope-guards.test.ts") continue;
        if (!/\.(?:ts|mjs|js)$/u.test(relative)) continue;
        expect(
          oldModuleImportPattern.test(readFileSync(file, "utf8")),
          `${relative} must not reference removed module paths`,
        ).toBe(false);
      }
    }
    const clientSource = readFileSync(path.join(root, "src/client.ts"), "utf8");
    for (const forbidden of ["startWorker", "WorkerHandle", "QueueService", "jobId"]) {
      expect(clientSource).not.toContain(forbidden);
    }
    const deleteDocumentsSource = readFileSync(
      path.join(root, "src/ingestion/delete-documents.ts"),
      "utf8",
    );
    const openRuntimeSource = readFileSync(path.join(root, "src/runtime/open-runtime.ts"), "utf8");
    expect(existsSync(path.join(root, "src/indexing/chunking.ts"))).toBe(false);
    expect(clientSource).not.toContain("validateDeleteDocumentsTargets");
    expect(deleteDocumentsSource).toContain("validateDeleteDocumentsTargets");
    expect(deleteDocumentsSource).toContain('runExclusive("delete-documents"');
    expect(openRuntimeSource).toContain("RagInstanceLock");
    expect(openRuntimeSource).not.toContain("validateDeleteDocumentsTargets");
    expect(openRuntimeSource).not.toContain("client.js");
    expect(clientSource).toContain("export async function openRagInternal");
    const contractSources = [
      ...walk(path.join(root, "src/contracts")),
      path.join(root, "src/adapters.ts"),
    ]
      .map((file) => readFileSync(file, "utf8"))
      .join("\n");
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
      expect(contractSources).not.toContain(forbidden);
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
