import { readdirSync, readFileSync, statSync } from "node:fs";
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
  it("public exports do not include removed or out-of-scope APIs", () => {
    const indexFile = path.join(root, "src/index.ts");
    const content = readFileSync(indexFile, "utf8");
    for (const forbidden of [
      "asTool",
      "RetrievalTool",
      "ToolSearchResult",
      "submitDocuments",
      "startWorker",
      "JobHandle",
      "buildIndex",
      "ask(",
      "preset",
      "rerank",
      "ResolvedConfig",
      "ResolvedEmbeddingConfig",
      "ResolvedMineruConfig",
      "ResolvedQdrantConfig",
    ]) {
      expect(content).not.toContain(forbidden);
    }
    const lexicalSource = readFileSync(path.join(root, "src/indexing/lexical.ts"), "utf8");
    expect(lexicalSource).not.toContain("evidence-store");
    expect(lexicalSource).not.toContain("EvidenceStore");

    const exported = Object.keys(api);
    expect(exported).toEqual(
      expect.arrayContaining(["Rag", "ConfigError", "IndexNotReadyError", "CONTRACT_VERSION"]),
    );
    for (const forbiddenKey of [
      "asTool",
      "ask",
      "submitDocuments",
      "startWorker",
      "JobHandle",
      "RetrievalTool",
      "ToolSearchResult",
      "buildIndex",
      "rerank",
      "preset",
    ]) {
      expect(exported).not.toContain(forbiddenKey);
    }
    const prototype = api.Rag.prototype as unknown as Record<string, unknown>;
    expect(typeof api.Rag.open).toBe("function");
    for (const method of ["addDocuments", "search", "status", "close"]) {
      expect(typeof prototype[method]).toBe("function");
    }
    for (const forbiddenMethod of [
      "asTool",
      "ask",
      "submitDocuments",
      "startWorker",
      "buildIndex",
    ]) {
      expect(prototype[forbiddenMethod]).toBeUndefined();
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
