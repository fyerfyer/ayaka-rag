import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ConfigError } from "../../src/errors.js";
import { DEFAULT_TABLE_PROJECTION_LABELS } from "../../src/indexing/table-projections.js";
import { loadLanguageResource } from "../../src/resources.js";
import { DEFAULT_ENGLISH_IDENTIFIER_CUES } from "../../src/text/identifiers.js";

const root = path.resolve(import.meta.dirname, "../..");

let tempResourcesDir: string | null = null;

function writeResourceDir(input: {
  stopwordLanguage?: string;
  stopwords?: unknown;
  omitMetadataField?: "source" | "sourceUrl" | "license" | "upstreamVersion";
  languageOverrides?: Record<string, unknown>;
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
      tableProjection: {
        columnsLabel: "columns",
        rowsLabel: "rows",
        notesLabel: "notes",
        columnFallbackPrefix: "col",
      },
      identifier: {
        simpleCueWords: ["code"],
        phraseCuePatterns: ["reference number"],
        periodPrefixes: ["FY"],
      },
      stopwordsFile: "stopwords/en.json",
      ...input.languageOverrides,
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
    expect(en.genericTitlePrefixes).toEqual(
      expect.arrayContaining([
        "table of contents",
        "contents",
        "preface",
        "foreword",
        "annual report",
      ]),
    );
    expect(en.genericTitlePrefixes).not.toContain(
      "united states securities and exchange commission",
    );
    expect(en.stopwords.has("the")).toBe(true);
    expect(en.stopwords.has("and")).toBe(true);
    expect(en.tableProjection).toEqual({
      columnsLabel: "columns",
      rowsLabel: "rows",
      notesLabel: "notes",
      columnFallbackPrefix: "col",
    });
    expect(en.identifierCues.simpleCueWords).toContain("code");
    expect(en.identifierCues.phraseCuePatterns).toContain("reference number");
    expect(en.identifierCues.periodPrefixes).toContain("FY");

    const zh = loadLanguageResource("zh");
    expect(zh.language).toBe("zh");
    expect(zh.genericTitlePrefixes).toEqual(
      expect.arrayContaining(["目录", "目次", "前言", "年度报告", "中华人民共和国"]),
    );
    expect(zh.stopwords.has("的")).toBe(true);
    expect(zh.stopwords.has("什么")).toBe(true);
    expect(zh.tableProjection).toEqual({
      columnsLabel: "列",
      rowsLabel: "行",
      notesLabel: "注释",
      columnFallbackPrefix: "列",
    });
    for (const cue of [
      "编号",
      "编码",
      "单号",
      "文号",
      "序号",
      "证件号",
      "订单号",
      "工单号",
      "参考号",
      "文档号",
      "表单号",
      "链接",
      "网址",
    ]) {
      expect(zh.identifierCues.simpleCueWords).toContain(cue);
    }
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

  it("rejects missing or invalid tableProjection and identifier resources", () => {
    const cases: Array<{ overrides: Record<string, unknown>; message: string }> = [
      { overrides: { tableProjection: undefined }, message: "tableProjection" },
      {
        overrides: { tableProjection: { columnsLabel: "columns" } },
        message: "tableProjection.rowsLabel",
      },
      {
        overrides: {
          tableProjection: {
            columnsLabel: "columns",
            rowsLabel: "",
            notesLabel: "notes",
            columnFallbackPrefix: "col",
          },
        },
        message: "tableProjection.rowsLabel",
      },
      { overrides: { identifier: undefined }, message: "identifier" },
      {
        overrides: {
          identifier: {
            simpleCueWords: "code",
            phraseCuePatterns: [],
            periodPrefixes: [],
          },
        },
        message: "identifier.simpleCueWords",
      },
      {
        overrides: {
          identifier: {
            simpleCueWords: ["code", ""],
            phraseCuePatterns: [],
            periodPrefixes: [],
          },
        },
        message: "identifier.simpleCueWords",
      },
      {
        overrides: {
          identifier: {
            simpleCueWords: ["code"],
            phraseCuePatterns: ["reference number"],
            periodPrefixes: [42],
          },
        },
        message: "identifier.periodPrefixes",
      },
    ];
    for (const testCase of cases) {
      const dir = writeResourceDir({ languageOverrides: testCase.overrides });
      try {
        loadLanguageResource("en", { resourcesDir: dir });
        throw new Error("expected ConfigError");
      } catch (error) {
        expect(error).toBeInstanceOf(ConfigError);
        expect((error as ConfigError).code).toBe("missing_resource");
        expect((error as ConfigError).message).toContain(testCase.message);
      } finally {
        rmSync(dir, { recursive: true, force: true });
        tempResourcesDir = null;
      }
    }
  });

  it("keeps internal English fallback cues/labels in sync with the en resource", () => {
    const en = loadLanguageResource("en");
    expect(DEFAULT_ENGLISH_IDENTIFIER_CUES).toEqual(en.identifierCues);
    expect(DEFAULT_TABLE_PROJECTION_LABELS).toEqual(en.tableProjection);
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
