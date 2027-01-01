import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, symlink } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const temp = await mkdtemp(path.join(os.tmpdir(), "ayaka-rag-verify-"));

try {
  const packOutput = execFileSync("npm", ["pack", "--json", "--pack-destination", temp], {
    cwd: root,
    encoding: "utf8",
  });
  const packInfo = JSON.parse(packOutput);
  const tarball = path.join(temp, packInfo[0].filename);
  const extractDir = path.join(temp, "extract");
  await mkdir(extractDir, { recursive: true });
  execFileSync("tar", ["-xzf", tarball, "-C", extractDir]);
  const packageDir = path.join(extractDir, "package");
  await symlink(path.join(root, "node_modules"), path.join(packageDir, "node_modules"));

  const mod = await import(pathToFileURL(path.join(packageDir, "dist", "index.js")).href);
  const adaptersMod = await import(
    pathToFileURL(path.join(packageDir, "dist", "adapters.js")).href
  );
  assert.deepEqual(Object.keys(adaptersMod), []);
  const fakeParser = {
    name: "fake-parser",
    supports: () => true,
    fingerprint: async () => "fp",
    parse: async () => {
      throw new Error("parse should not be called during open");
    },
    close: async () => {},
  };
  const fakeVectorStore = {
    name: "fake-vector",
    collection: null,
    ensureCollection: async () => {},
    upsert: async () => {},
    search: async () => [],
    delete: async () => {},
    count: async () => 0,
    close: async () => {},
  };
  const dataDir = path.join(temp, "kb");
  const config = {
    dataDir,
    language: "zh",
    embedding: { endpoint: "http://127.0.0.1:1/v1/embeddings", model: "fake" },
  };
  const rag = await mod.Rag.open(config, { parser: fakeParser, vectorStore: fakeVectorStore });
  const status = await rag.status();
  assert.equal(status.state, "empty");
  assert.equal(status.configuration.language, "zh");
  assert.equal(existsSync(path.join(dataDir, ".rag.lock")), true);
  await assert.rejects(
    mod.Rag.open(config, { parser: fakeParser, vectorStore: fakeVectorStore }),
    (error) => error instanceof mod.RagLockedError && error.code === "rag_locked",
  );
  const notices = await readFile(
    path.join(packageDir, "dist", "resources", "THIRD_PARTY_NOTICES.md"),
    "utf8",
  );
  assert.match(notices, /stopwords-iso/);
  await rag.close();
  assert.equal(existsSync(path.join(dataDir, ".rag.lock")), false);
  const extraArgRag = await mod.Rag.open(
    config,
    { parser: fakeParser, vectorStore: fakeVectorStore },
    { attempts: 0, pollIntervalMs: -1 },
  );
  assert.equal((await extraArgRag.status()).state, "empty");
  await extraArgRag.close();
  assert.equal(typeof mod.ConfigError, "function");
  assert.equal(typeof mod.JobError, "function");
  assert.equal(typeof mod.IngestLockedError, "function");
  assert.equal(typeof mod.IngestCancelledError, "function");
  assert.equal(typeof mod.RagLockedError, "function");
  assert.equal(typeof mod.RerankError, "function");
  assert.equal(mod.CONTRACT_VERSION, "5");
  assert.equal(typeof mod.JobHandle, "function");
  assert.equal(typeof mod.Rag.open, "function");
  assert.equal(mod.Rag.open.length, 2);
  assert.throws(
    () => new mod.JobHandle({ assertOpen() {} }, {}, "job-x"),
    (error) => error instanceof mod.InvalidArgumentError,
  );
  assert.deepEqual(
    Object.keys(mod).sort(),
    [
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
    ].sort(),
  );
  const indexDts = await readFile(path.join(packageDir, "dist", "index.d.ts"), "utf8");
  for (const forbiddenType of [
    "Chunk",
    "Page",
    "Block",
    "ImageAsset",
    "IndexManifest",
    "IndexProjectionInfo",
    "RetrievedChunk",
    "IngestEvent",
    "AddDocumentsOptions",
    "openRagInternal",
    "RerankClient",
  ]) {
    assert.equal(
      new RegExp(`\\b${forbiddenType}\\b`).test(indexDts),
      false,
      `package types must not export ${forbiddenType}`,
    );
  }
  for (const forbiddenType of [
    "Parser",
    "ParserSource",
    "SourceRef",
    "ParseContext",
    "ParseResult",
    "VectorStore",
    "VectorPayload",
    "VectorRecord",
    "VectorQuery",
    "VectorFilters",
    "VectorHit",
    "VectorPointRef",
    "CollectionSpec",
  ]) {
    assert.equal(
      new RegExp(`\\b${forbiddenType}\\b`).test(indexDts),
      false,
      `root package types must not export SPI type ${forbiddenType}`,
    );
  }
  assert.equal(
    /\bResolved[A-Za-z]*\b/.test(indexDts),
    false,
    "must not export internal Resolved* types",
  );
  for (const expectedType of [
    "KBStatusIssue",
    "KBStatusIssueCode",
    "Document",
    "EvidenceItem",
    "ChunkType",
    "CitationSource",
    "Table",
    "TableCell",
  ]) {
    assert.equal(
      indexDts.includes(expectedType),
      true,
      `package types must export ${expectedType}`,
    );
  }
  const adaptersDts = await readFile(path.join(packageDir, "dist", "adapters.d.ts"), "utf8");
  for (const expectedType of [
    "Parser",
    "ParserSource",
    "SourceRef",
    "ParseContext",
    "ParseResult",
    "Page",
    "Block",
    "ImageAsset",
    "VectorStore",
    "CollectionSpec",
    "VectorPayload",
    "VectorRecord",
    "VectorFilters",
    "VectorQuery",
    "VectorHit",
    "VectorPointRef",
    "Table",
    "TableCell",
  ]) {
    assert.equal(
      adaptersDts.includes(expectedType),
      true,
      `adapters types must export ${expectedType}`,
    );
  }
  const adapterDtsOldPath =
    /(?:ingestion\/parsers\/types|indexing\/vectorstores\/types|models)\.js/.test(adaptersDts);
  assert.equal(adapterDtsOldPath, false, "adapters types must not re-export old modules");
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
    assert.equal(typeof mod.Rag.prototype[method], "function");
  }
  assert.equal(mod.Rag.prototype.startWorker, undefined);
  assert.equal(mod.Rag.prototype.addDocuments, undefined);
  for (const forbidden of [
    "QueueDriver",
    "QueueConfigInput",
    "RedisConfigInput",
    "StartWorkerOptions",
    "WorkerHandle",
    "RerankClient",
    "asTool",
    "ask",
    "RetrievedChunk",
    "IngestEvent",
    "AddDocumentsOptions",
    "Chunk",
    "Page",
    "Block",
    "ImageAsset",
    "IndexManifest",
    "IndexProjectionInfo",
    "Parser",
    "VectorStore",
    "ParserSource",
    "SourceRef",
    "ParseContext",
    "ParseResult",
    "VectorPayload",
    "VectorQuery",
    "VectorFilters",
    "VectorHit",
    "VectorRecord",
    "CollectionSpec",
    "VectorPointRef",
    "openRagInternal",
    "JOB_HANDLE_CONSTRUCTION_TOKEN",
  ]) {
    assert.equal(forbidden in mod, false, `package must not export ${forbidden}`);
  }
  const extractedPkg = JSON.parse(await readFile(path.join(packageDir, "package.json"), "utf8"));
  assert.equal(extractedPkg.name, "@ayaka-rag/core");
  assert.deepEqual(extractedPkg.exports, {
    ".": { types: "./dist/index.d.ts", import: "./dist/index.js" },
    "./adapters": { types: "./dist/adapters.d.ts", import: "./dist/adapters.js" },
  });
  assert.equal(existsSync(path.join(packageDir, "dist", "adapters.js")), true);
  assert.equal(existsSync(path.join(packageDir, "dist", "adapters.d.ts")), true);
  assert.equal(existsSync(path.join(packageDir, "dist", "models.js")), false);
  assert.equal(extractedPkg.bin, undefined);
  assert.equal(existsSync(path.join(packageDir, "dist", "cli.js")), false);
  assert.equal(extractedPkg.repository?.url, "https://github.com/fyerfyer/ayaka-rag.git");
  assert.equal(extractedPkg.homepage, "https://github.com/fyerfyer/ayaka-rag#readme");
  assert.equal(extractedPkg.bugs?.url, "https://github.com/fyerfyer/ayaka-rag/issues");
  assert.equal(Array.isArray(extractedPkg.keywords) && extractedPkg.keywords.length > 0, true);
  assert.equal(extractedPkg.publishConfig?.access, "public");
  assert.equal(existsSync(path.join(packageDir, "README.md")), true);
  assert.equal(existsSync(path.join(packageDir, "README.zh.md")), true);
  assert.equal(existsSync(path.join(packageDir, "LICENSE")), true);

  const consumerDir = path.join(temp, "consumer");
  await mkdir(path.join(consumerDir, "node_modules", "@ayaka-rag"), { recursive: true });
  await symlink(packageDir, path.join(consumerDir, "node_modules", "@ayaka-rag", "core"));
  const consumerOutput = execFileSync(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      'const root = await import("@ayaka-rag/core"); const adapters = await import("@ayaka-rag/core/adapters"); console.log([root.CONTRACT_VERSION, Object.keys(adapters).length, Object.keys(root).length].join(":"));',
    ],
    { cwd: consumerDir, encoding: "utf8" },
  ).trim();
  assert.equal(consumerOutput, "5:0:16");
  console.log(`verify-package ok: ${packInfo[0].filename} (${packInfo[0].files.length} files)`);
} finally {
  await rm(temp, { recursive: true, force: true });
}
