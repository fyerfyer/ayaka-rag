import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, symlink } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const toolsDir = path.join(root, "packages", "tools");
const toolsPkg = JSON.parse(await readFile(path.join(toolsDir, "package.json"), "utf8"));
const temp = await mkdtemp(path.join(os.tmpdir(), "ayaka-rag-tools-verify-"));

try {
  execFileSync("pnpm", ["pack", "--pack-destination", temp], {
    cwd: toolsDir,
    encoding: "utf8",
  });
  const tarballBase = `${toolsPkg.name.replace(/^@/, "").replaceAll("/", "-")}-${toolsPkg.version}.tgz`;
  const tarball = path.join(temp, tarballBase);
  assert.equal(existsSync(tarball), true, `expected tarball ${tarball}`);
  const extractDir = path.join(temp, "extract");
  await mkdir(extractDir, { recursive: true });
  execFileSync("tar", ["-xzf", tarball, "-C", extractDir]);
  const packageDir = path.join(extractDir, "package");
  const extractedPkg = JSON.parse(await readFile(path.join(packageDir, "package.json"), "utf8"));

  assert.equal(extractedPkg.name, "@ayaka-rag/tools");
  assert.equal(extractedPkg.version, toolsPkg.version);
  assert.equal(extractedPkg.type, "module");
  assert.deepEqual(extractedPkg.exports, {
    ".": { types: "./dist/index.d.ts", import: "./dist/index.js" },
  });
  assert.deepEqual(extractedPkg.peerDependencies, { "@ayaka-rag/core": "^0.1.0" });
  assert.equal(extractedPkg.dependencies, undefined);
  assert.equal(extractedPkg.bin, undefined);
  assert.equal(JSON.stringify(extractedPkg).includes("workspace:"), false);
  assert.equal(extractedPkg.publishConfig?.access, "public");
  assert.equal(extractedPkg.repository?.url, "https://github.com/fyerfyer/ayaka-rag.git");
  assert.equal(extractedPkg.repository?.directory, "packages/tools");
  assert.equal(existsSync(path.join(packageDir, "dist", "index.js")), true);
  assert.equal(existsSync(path.join(packageDir, "dist", "index.d.ts")), true);
  assert.equal(existsSync(path.join(packageDir, "README.md")), true);
  assert.equal(existsSync(path.join(packageDir, "LICENSE")), true);

  const indexDts = await readFile(path.join(packageDir, "dist", "index.d.ts"), "utf8");
  for (const expected of [
    "createRagTools",
    "RAG_TOOL_NAMES",
    "RagTools",
    "RagTool",
    "SearchToolInput",
    "GetDocumentToolInput",
    "GetTableToolInput",
    "GetMediaToolInput",
    "RagMediaResult",
  ]) {
    assert.equal(indexDts.includes(expected), true, `dist/index.d.ts must export ${expected}`);
  }
  for (const forbidden of ["submitDocuments", "deleteDocuments", "repairIndex"]) {
    assert.equal(
      indexDts.includes(forbidden),
      false,
      `dist/index.d.ts must not expose ${forbidden}`,
    );
  }

  // Node resolves bare imports from the real path of a symlinked package, so link the
  // core peer package next to the extracted tools package as well as in the consumer.
  await mkdir(path.join(packageDir, "node_modules", "@ayaka-rag"), { recursive: true });
  await symlink(root, path.join(packageDir, "node_modules", "@ayaka-rag", "core"));
  const consumerDir = path.join(temp, "consumer");
  await mkdir(path.join(consumerDir, "node_modules", "@ayaka-rag"), { recursive: true });
  await symlink(packageDir, path.join(consumerDir, "node_modules", "@ayaka-rag", "tools"));
  await symlink(root, path.join(consumerDir, "node_modules", "@ayaka-rag", "core"));
  const consumerScript = `
    import { createRagTools, RAG_TOOL_NAMES } from "@ayaka-rag/tools";
    const calls = [];
    const rag = {
      async search(query, options) {
        calls.push(["search", query, options]);
        return { contractVersion: "5", query, indexVersion: "idx", hits: [], context: [] };
      },
      async getDocument(id) {
        calls.push(["getDocument", id]);
        return id === "doc-1" ? { id, version: 1, sourcePath: "/a.pdf", sourceHash: "h", filename: "a.pdf", title: "A", pageCount: 1, parserVersion: null, createdAt: "2027-01-01T00:00:00Z", userMetadata: {} } : null;
      },
      async getTable(id) {
        calls.push(["getTable", id]);
        return id === "t-1" ? { table: { id }, cells: [] } : null;
      },
      async getMedia(documentId, assetName) {
        calls.push(["getMedia", documentId, assetName]);
        return assetName === "fig.png" ? { documentId, name: assetName, mimeType: "image/png", data: new Uint8Array([1, 2, 255]) } : null;
      },
    };
    const tools = createRagTools(rag);
    if (JSON.stringify(Object.keys(tools)) !== JSON.stringify(RAG_TOOL_NAMES)) throw new Error("tool keys mismatch");
    const result = await tools.search.execute({ query: "alpha", topK: 3 });
    if (result.contractVersion !== "5" || !calls.some((call) => call[0] === "search")) throw new Error("search mapping failed");
    if ((await tools.get_document.execute({ documentId: "doc-1" }))?.id !== "doc-1") throw new Error("get_document mapping failed");
    if ((await tools.get_table.execute({ tableId: "t-1" }))?.table.id !== "t-1") throw new Error("get_table mapping failed");
    const media = await tools.get_media.execute({ documentId: "doc-1", assetName: "fig.png" });
    if (media?.byteLength !== 3 || media?.dataBase64 !== Buffer.from([1, 2, 255]).toString("base64")) throw new Error("get_media mapping failed");
    await tools.get_media.execute({ documentId: "doc-1", assetName: "missing.png" });
    console.log("ok");
  `;
  const output = execFileSync(process.execPath, ["--input-type=module", "-e", consumerScript], {
    cwd: consumerDir,
    encoding: "utf8",
  }).trim();
  assert.equal(output, "ok");
  console.log(
    `verify-tools-package ok: ${path.basename(tarball)} (${extractedPkg.version}, peer @ayaka-rag/core ${extractedPkg.peerDependencies["@ayaka-rag/core"]})`,
  );
} finally {
  await rm(temp, { recursive: true, force: true });
}
