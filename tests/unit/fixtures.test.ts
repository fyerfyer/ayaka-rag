import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { analyzeQuery } from "../../src/query/rules.js";
import { reciprocalRankFusion } from "../../src/retrieval/fusion.js";
import { prepareLexicalQuery, prepareLexicalText } from "../../src/text/lexical-tokens.js";

const root = path.resolve(import.meta.dirname, "../..");

describe("static fixtures", () => {
  it("provides parseable MinerU and table fixtures without Python dependencies", () => {
    const mineruFixture = path.join(root, "tests/fixtures/mineru-structured-content.json");
    expect(existsSync(mineruFixture)).toBe(true);
    const payload = JSON.parse(readFileSync(mineruFixture, "utf8")) as { pages?: unknown[] };
    expect(Array.isArray(payload.pages)).toBe(true);
    expect(payload.pages?.length).toBeGreaterThan(0);

    const htmlFixture = path.join(root, "tests/fixtures/table-html.html");
    expect(readFileSync(htmlFixture, "utf8").toLowerCase()).toContain("<table");
    const markdownFixture = path.join(root, "tests/fixtures/table-markdown.md");
    expect(readFileSync(markdownFixture, "utf8")).toContain("|");
  });

  it("drives lexical tokenization and retrieval rule behavior from static cases", () => {
    const lexical = JSON.parse(
      readFileSync(path.join(root, "tests/fixtures/lexical-cases.json"), "utf8"),
    ) as {
      textCases: Array<{ input: string; expected: string }>;
      queryCases: Array<{ query: string; stopwords: string[]; expected: string[] }>;
    };
    for (const testCase of lexical.textCases) {
      expect(prepareLexicalText(testCase.input)).toBe(testCase.expected);
    }
    for (const testCase of lexical.queryCases) {
      expect(
        prepareLexicalQuery(testCase.query, { stopwords: new Set(testCase.stopwords) }),
      ).toEqual(testCase.expected);
    }

    const retrieval = JSON.parse(
      readFileSync(path.join(root, "tests/fixtures/retrieval-cases.json"), "utf8"),
    ) as {
      queryCases: Array<{ query: string; expected: ReturnType<typeof analyzeQuery> }>;
      rrfCase: {
        lists: Parameters<typeof reciprocalRankFusion>[0];
        k: number;
        expectedOrder: string[];
        expectedTopScore: number;
      };
    };
    for (const testCase of retrieval.queryCases) {
      expect(analyzeQuery(testCase.query)).toEqual(testCase.expected);
    }
    const fused = reciprocalRankFusion(retrieval.rrfCase.lists, { k: retrieval.rrfCase.k });
    expect(fused.map((hit) => hit.chunkId)).toEqual(retrieval.rrfCase.expectedOrder);
    expect(fused[0]?.score).toBeCloseTo(retrieval.rrfCase.expectedTopScore, 12);
  });
});
