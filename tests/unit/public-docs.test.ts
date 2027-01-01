import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const root = path.resolve(import.meta.dirname, "../..");

function publicDocs(): string[] {
  const userDir = path.join(root, "docs", "user");
  return [
    path.join(root, "README.md"),
    path.join(root, "README.zh.md"),
    path.join(root, "docs", "ARCHITECTURE.md"),
    path.join(root, "packages", "tools", "README.md"),
    ...readdirSync(userDir)
      .filter((name) => name.endsWith(".md"))
      .map((name) => path.join(userDir, name)),
  ];
}

describe("public documentation guards", () => {
  it("keeps public docs free of internal docs paths and private infrastructure", () => {
    for (const file of publicDocs()) {
      const relative = path.relative(root, file);
      const content = readFileSync(file, "utf8");
      for (const forbidden of [
        "docs/dev",
        "/tmp/opencode",
        "127.0.0.1",
        "fbmao-tunnel",
        "docs/dev/tasks",
      ]) {
        expect(content, `${relative} must not mention ${forbidden}`).not.toContain(forbidden);
      }
    }
  });

  it("provides bilingual READMEs with install, quickstart, close and tools guidance", () => {
    const readme = readFileSync(path.join(root, "README.md"), "utf8");
    const readmeZh = readFileSync(path.join(root, "README.zh.md"), "utf8");
    for (const [name, content] of [
      ["README.md", readme],
      ["README.zh.md", readmeZh],
    ] as const) {
      expect(content, `${name} install`).toContain("npm install @ayaka-rag/core");
      expect(content, `${name} close`).toContain("rag.close()");
      expect(content, `${name} tools package`).toContain("@ayaka-rag/tools");
      expect(content, `${name} architecture link`).toContain("docs/ARCHITECTURE.md");
    }
    expect(readme).toContain("README.zh.md");
    expect(readmeZh).toContain("README.md");
    expect(existsSync(path.join(root, "packages", "tools", "README.md"))).toBe(true);
  });

  it("resolves relative Markdown links in public docs", () => {
    for (const file of publicDocs()) {
      const relative = path.relative(root, file);
      const content = readFileSync(file, "utf8");
      for (const match of content.matchAll(/\]\(([^)\s]+)\)/g)) {
        const target = match[1];
        if (!target || target.startsWith("http://") || target.startsWith("https://")) continue;
        if (target.startsWith("#")) continue;
        const normalized = target.split("#")[0];
        if (!normalized) continue;
        const resolved = path.resolve(path.dirname(file), normalized);
        expect(existsSync(resolved), `${relative} has broken relative link ${target}`).toBe(true);
      }
    }
  });
});
