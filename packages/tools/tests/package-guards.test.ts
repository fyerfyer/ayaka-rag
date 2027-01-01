import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const packageRoot = path.resolve(import.meta.dirname, "..");

function walk(dir: string): string[] {
  const files: string[] = [];
  for (const entry of readdirSync(dir)) {
    const full = path.join(dir, entry);
    if (statSync(full).isDirectory()) files.push(...walk(full));
    else if (full.endsWith(".ts")) files.push(full);
  }
  return files;
}

describe("@ayaka-rag/tools package guards", () => {
  it("declares a minimal public package with only the @ayaka-rag/core peer dependency", () => {
    const pkg = JSON.parse(readFileSync(path.join(packageRoot, "package.json"), "utf8")) as {
      name: string;
      version: string;
      type: string;
      exports?: Record<string, unknown>;
      files?: string[];
      dependencies?: Record<string, string>;
      devDependencies?: Record<string, string>;
      peerDependencies?: Record<string, string>;
      bin?: unknown;
      publishConfig?: Record<string, unknown>;
      repository?: { url?: string; directory?: string };
      engines?: Record<string, string>;
    };
    expect(pkg.name).toBe("@ayaka-rag/tools");
    expect(pkg.version).toBe("0.1.0");
    expect(pkg.type).toBe("module");
    expect(pkg.exports).toEqual({
      ".": { types: "./dist/index.d.ts", import: "./dist/index.js" },
    });
    expect(pkg.files).toEqual(expect.arrayContaining(["dist", "README.md", "LICENSE"]));
    expect(pkg.dependencies).toBeUndefined();
    expect(pkg.devDependencies).toBeUndefined();
    expect(pkg.bin).toBeUndefined();
    expect(Object.keys(pkg.peerDependencies ?? {})).toEqual(["@ayaka-rag/core"]);
    expect(pkg.peerDependencies?.["@ayaka-rag/core"]).toBe("workspace:^0.1.0");
    expect(pkg.publishConfig).toEqual({ access: "public" });
    expect(pkg.repository?.url).toBe("https://github.com/fyerfyer/ayaka-rag.git");
    expect(pkg.repository?.directory).toBe("packages/tools");
    expect(pkg.engines?.node).toBe(">=22.12.0");
  });

  it("imports only @ayaka-rag/core, relative modules and Node built-ins and stays read-only", () => {
    const allowedExternal = new Set(["@ayaka-rag/core", "node:buffer"]);
    const forbiddenTokens = [
      "submitDocuments",
      "deleteDocuments",
      "repairIndex",
      "listDocuments",
      "startWorker",
      "asTool",
      "close",
      "status",
    ];
    for (const file of walk(path.join(packageRoot, "src"))) {
      const content = readFileSync(file, "utf8");
      for (const match of content.matchAll(/from\s+["']([^"']+)["']/g)) {
        const specifier = match[1];
        if (!specifier || specifier.startsWith(".")) continue;
        expect(
          allowedExternal.has(specifier) || specifier.startsWith("node:"),
          `${path.relative(packageRoot, file)} imports ${specifier}`,
        ).toBe(true);
      }
      for (const token of forbiddenTokens) {
        expect(
          content,
          `${path.relative(packageRoot, file)} must not reference ${token}`,
        ).not.toContain(token);
      }
    }
  });
});
