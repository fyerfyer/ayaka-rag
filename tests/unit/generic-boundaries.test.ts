import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const root = path.resolve(import.meta.dirname, "../..");

function walk(dir: string, extensions: string[]): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    if (["node_modules", "dist", ".git", ".vitest-cache"].includes(entry)) continue;
    const full = path.join(dir, entry);
    if (statSync(full).isDirectory()) {
      out.push(...walk(full, extensions));
    } else if (extensions.some((ext) => full.endsWith(ext))) {
      out.push(full);
    }
  }
  return out;
}

describe("generic runtime boundaries", () => {
  it("runtime source does not contain dataset, gold, questionType or domain hardcoding", () => {
    const files = walk(path.join(root, "src"), [".ts"]);
    const forbidden = [
      "question_type",
      "questionType",
      "gold_",
      "financebench",
      "tatqa",
      "finqa",
      "nfcorpus",
      "scifact",
      "musique",
      "2wiki",
      "dataset",
      "benchmark",
    ];
    for (const file of files) {
      const content = readFileSync(file, "utf8").toLowerCase();
      for (const token of forbidden) {
        expect(
          content,
          `${path.relative(root, file)} contains forbidden token ${token}`,
        ).not.toContain(token.toLowerCase());
      }
    }
  });

  it("package source contains no Python files or LLM/Generation modules", () => {
    const rootEntries = readdirSync(root).filter(
      (name) => !["docs", "node_modules", "dist", ".git"].includes(name),
    );
    const allFiles: string[] = [];
    for (const entry of rootEntries) {
      const full = path.join(root, entry);
      if (statSync(full).isDirectory()) {
        allFiles.push(...walk(full, [".py", ".ts", ".js", ".mjs", ".json"]));
      } else {
        allFiles.push(full);
      }
    }
    expect(allFiles.filter((file) => file.endsWith(".py"))).toEqual([]);
    const srcDirs = readdirSync(path.join(root, "src"));
    for (const forbiddenDir of ["generation", "evaluation", "webapp", "wiki", "agent", "tool.ts"]) {
      expect(srcDirs).not.toContain(forbiddenDir);
    }
  });
});
