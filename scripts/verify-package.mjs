import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rm, symlink } from "node:fs/promises";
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
  const rag = await mod.Rag.open(
    {
      dataDir: path.join(temp, "kb"),
      language: "zh",
      embedding: { endpoint: "http://127.0.0.1:1/v1/embeddings", model: "fake" },
    },
    { parser: fakeParser, vectorStore: fakeVectorStore },
  );
  const status = await rag.status();
  assert.equal(status.state, "empty");
  assert.equal(status.configuration.language, "zh");
  const notices = await import("node:fs/promises").then((fs) =>
    fs.readFile(path.join(packageDir, "dist", "resources", "THIRD_PARTY_NOTICES.md"), "utf8"),
  );
  assert.match(notices, /stopwords-iso/);
  await rag.close();
  assert.equal(typeof mod.ConfigError, "function");
  console.log(`verify-package ok: ${packInfo[0].filename} (${packInfo[0].files.length} files)`);
} finally {
  await rm(temp, { recursive: true, force: true });
}
