import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ConfigError } from "../../src/errors.js";
import { loadLanguageResource } from "../../src/resources.js";

const root = path.resolve(import.meta.dirname, "../..");

let tempResourcesDir: string | null = null;

function writeResourceDir(input: {
  stopwordLanguage?: string;
  stopwords?: unknown;
  omitMetadataField?: "source" | "sourceUrl" | "license" | "upstreamVersion";
}): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), "ayaka-resources-"));
  tempResourcesDir = dir;
  mkdirSync(path.join(dir, "languages"), { recursive: true });
  mkdirSync(path.join(dir, "stopwords"), { recursive: true });
  writeFileSync(
    path.join(dir, "languages", "en.json"),
    JSON.stringify({
      language: "en",
      version: 1,
      genericTitlePrefixes: ["table of contents"],
      stopwordsFile: "stopwords/en.json",
    }),
  );
  const stopwordResource: Record<string, unknown> = {
    language: input.stopwordLanguage ?? "en",
    version: 1,
    source: "stopwords-iso/stopwords-en@0.3.0",
    sourceUrl: "https://github.com/stopwords-iso/stopwords-en",
    license: "MIT",
    upstreamVersion: "0.3.0",
    stopwords: input.stopwords ?? ["the"],
  };
  if (input.omitMetadataField !== undefined) {
    delete stopwordResource[input.omitMetadataField];
  }
  writeFileSync(path.join(dir, "stopwords", "en.json"), JSON.stringify(stopwordResource));
  return dir;
}

describe("loadLanguageResource", () => {
  beforeEach(() => {
    tempResourcesDir = null;
  });

  afterEach(() => {
    if (tempResourcesDir !== null) {
      rmSync(tempResourcesDir, { recursive: true, force: true });
      tempResourcesDir = null;
    }
  });

  it("loads bundled en/zh resources", () => {
    const en = loadLanguageResource("en");
    expect(en.language).toBe("en");
    expect(en.genericTitlePrefixes).toContain("table of contents");
    expect(en.genericTitlePrefixes).not.toContain(
      "united states securities and exchange commission",
    );
    expect(en.stopwords.has("the")).toBe(true);
    expect(en.stopwords.has("and")).toBe(true);

    const zh = loadLanguageResource("zh");
    expect(zh.language).toBe("zh");
    expect(zh.genericTitlePrefixes).toContain("目录");
    expect(zh.stopwords.has("的")).toBe(true);
    expect(zh.stopwords.has("什么")).toBe(true);
  });

  it("vendors open-source stopwords with provenance metadata and no numeric-only entries", () => {
    for (const language of ["en", "zh"]) {
      const resourcePath = path.join(root, "resources", "stopwords", `${language}.json`);
      const raw = JSON.parse(readFileSync(resourcePath, "utf8")) as {
        language: string;
        source?: unknown;
        sourceUrl?: unknown;
        license?: unknown;
        upstreamVersion?: unknown;
        stopwords: unknown[];
      };
      expect(raw.language).toBe(language);
      expect(raw.source).toContain("stopwords-iso");
      expect(raw.sourceUrl).toContain("github.com/stopwords-iso");
      expect(raw.license).toBe("MIT");
      expect(typeof raw.upstreamVersion).toBe("string");
      expect(raw.stopwords.length).toBeGreaterThan(40);
      for (const word of raw.stopwords) {
        expect(typeof word).toBe("string");
        expect(/\p{L}/u.test(word as string)).toBe(true);
      }
    }
    const noticesPath = path.join(root, "resources", "THIRD_PARTY_NOTICES.md");
    expect(existsSync(noticesPath)).toBe(true);
    expect(readFileSync(noticesPath, "utf8")).toContain("stopwords-iso");
  });

  it("rejects stopword resources with missing metadata, language mismatch, or empty lists", () => {
    const metadataDir = writeResourceDir({ omitMetadataField: "license" });
    try {
      loadLanguageResource("en", { resourcesDir: metadataDir });
      throw new Error("expected ConfigError");
    } catch (error) {
      expect(error).toBeInstanceOf(ConfigError);
      expect((error as ConfigError).code).toBe("missing_resource");
      expect((error as ConfigError).message).toContain("license");
    }
    rmSync(metadataDir, { recursive: true, force: true });
    tempResourcesDir = null;

    const mismatchDir = writeResourceDir({ stopwordLanguage: "zh" });
    try {
      loadLanguageResource("en", { resourcesDir: mismatchDir });
      throw new Error("expected ConfigError");
    } catch (error) {
      expect(error).toBeInstanceOf(ConfigError);
      expect((error as ConfigError).code).toBe("missing_resource");
      expect((error as ConfigError).message).toContain("does not match language");
    }
    rmSync(mismatchDir, { recursive: true, force: true });
    tempResourcesDir = null;

    const emptyDir = writeResourceDir({ stopwords: [] });
    try {
      loadLanguageResource("en", { resourcesDir: emptyDir });
      throw new Error("expected ConfigError");
    } catch (error) {
      expect(error).toBeInstanceOf(ConfigError);
      expect((error as ConfigError).code).toBe("missing_resource");
      expect((error as ConfigError).message).toContain("contains no stopwords");
    }
  });

  it("rejects unknown languages with ConfigError", () => {
    expect(() => loadLanguageResource("fr")).toThrow(ConfigError);
    try {
      loadLanguageResource("fr");
    } catch (error) {
      expect((error as ConfigError).code).toBe("unknown_language");
    }
  });
});
