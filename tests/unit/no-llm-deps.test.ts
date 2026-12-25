import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const root = path.resolve(import.meta.dirname, "../..");

function walk(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    const full = path.join(dir, entry);
    if (statSync(full).isDirectory()) {
      out.push(...walk(full));
    } else if (full.endsWith(".ts")) {
      out.push(full);
    }
  }
  return out;
}

describe("no LLM / generation / agent imports in runtime source", () => {
  it("imports only allowed external packages", () => {
    const allowed = new Set([
      "better-sqlite3",
      "@qdrant/js-client-rest",
      "cheerio",
      "marked",
      "uuid",
      "p-retry",
      "p-map",
      "zod",
      "node:fs",
      "node:fs/promises",
      "node:path",
      "node:url",
      "node:crypto",
      "node:net",
      "node:os",
      "node:child_process",
      "node:http",
      "node:events",
      "node:zlib",
    ]);
    const importRe = /from\s+["']([^"']+)["']/g;
    for (const file of walk(path.join(root, "src"))) {
      const content = readFileSync(file, "utf8");
      for (const match of content.matchAll(importRe)) {
        const specifier = match[1];
        if (!specifier || specifier.startsWith(".")) continue;
        expect(allowed.has(specifier), `${path.relative(root, file)} imports ${specifier}`).toBe(
          true,
        );
      }
    }
  });
});
