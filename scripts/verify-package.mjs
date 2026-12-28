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
  assert.equal(typeof mod.ConfigError, "function");
  assert.equal(typeof mod.JobError, "function");
  assert.equal(typeof mod.IngestLockedError, "function");
  assert.equal(typeof mod.IngestCancelledError, "function");
  assert.equal(typeof mod.RagLockedError, "function");
  assert.equal(typeof mod.RerankError, "function");
  assert.equal(mod.CONTRACT_VERSION, "2");
  assert.equal(typeof mod.JobHandle, "function");
  assert.equal(typeof mod.Rag.open, "function");
  for (const method of ["submitDocuments", "search", "status", "close"]) {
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
  ]) {
    assert.equal(forbidden in mod, false, `package must not export ${forbidden}`);
  }
  const extractedPkg = JSON.parse(await readFile(path.join(packageDir, "package.json"), "utf8"));
  assert.equal(extractedPkg.bin, undefined);
  assert.equal(existsSync(path.join(packageDir, "dist", "cli.js")), false);
  console.log(`verify-package ok: ${packInfo[0].filename} (${packInfo[0].files.length} files)`);
} finally {
  await rm(temp, { recursive: true, force: true });
}
