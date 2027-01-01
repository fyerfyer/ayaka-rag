import { existsSync, readFileSync } from "node:fs";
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

  it("declares npm metadata, publish config and public README files", () => {
    const pkg = JSON.parse(readFileSync(path.join(root, "package.json"), "utf8")) as {
      name?: string;
      description?: string;
      repository?: { type?: string; url?: string };
      homepage?: string;
      bugs?: { url?: string };
      keywords?: string[];
      files?: string[];
      publishConfig?: { access?: string };
    };
    expect(pkg.name).toBe("@ayaka-rag/core");
    expect(pkg.description).toBeTruthy();
    expect(pkg.repository).toEqual({
      type: "git",
      url: "https://github.com/fyerfyer/ayaka-rag.git",
    });
    expect(pkg.homepage).toBe("https://github.com/fyerfyer/ayaka-rag#readme");
    expect(pkg.bugs?.url).toBe("https://github.com/fyerfyer/ayaka-rag/issues");
    expect(Array.isArray(pkg.keywords) && pkg.keywords.length > 0).toBe(true);
    expect(pkg.publishConfig).toEqual({ access: "public" });
    expect(pkg.files).toEqual(
      expect.arrayContaining(["dist", "README.md", "README.zh.md", "LICENSE"]),
    );
    for (const file of ["README.md", "README.zh.md", "LICENSE", "packages/tools/README.md"]) {
      expect(existsSync(path.join(root, file)), `${file} must exist`).toBe(true);
    }
  });
});
