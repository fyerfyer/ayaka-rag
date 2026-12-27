import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const root = path.resolve(import.meta.dirname, "../..");

describe("runtime dependency policy", () => {
  it("allows only the approved runtime dependencies and no bin", () => {
    const pkg = JSON.parse(readFileSync(path.join(root, "package.json"), "utf8")) as {
      dependencies?: Record<string, string>;
      devDependencies?: Record<string, string>;
      bin?: Record<string, string>;
    };
    const allowed = [
      "@qdrant/js-client-rest",
      "better-sqlite3",
      "cheerio",
      "marked",
      "p-map",
      "p-retry",
      "uuid",
      "zod",
    ].sort();
    expect(Object.keys(pkg.dependencies ?? {}).sort()).toEqual(allowed);
    expect(pkg.bin).toBeUndefined();
    const allDeps = { ...(pkg.dependencies ?? {}), ...(pkg.devDependencies ?? {}) };
    const forbidden = [
      "openai",
      "langchain",
      "llamaindex",
      "ai",
      "anthropic",
      "@google/generative-ai",
      "yaml",
      "axios",
      "bullmq",
      "ioredis",
    ];
    for (const name of forbidden) {
      expect(Object.keys(allDeps)).not.toContain(name);
    }
  });
});
