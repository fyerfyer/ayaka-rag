import { describe, expect, it } from "vitest";
import { InvalidArgumentError } from "../../src/errors.js";
import { analyzeQuery } from "../../src/query/rules.js";
import { loadLanguageResource } from "../../src/resources.js";

describe("analyzeQuery", () => {
  it("rejects empty, blank, and non-string queries", () => {
    for (const query of ["", "   ", "\n\t"]) {
      expect(() => analyzeQuery(query)).toThrow(InvalidArgumentError);
    }
    expect(() => analyzeQuery(null as unknown as string)).toThrow(InvalidArgumentError);
  });

  it("routes strong identifiers to the exact channel", () => {
    const url = analyzeQuery("  see https://example.com/spec  ");
    expect(url).toEqual({
      queryType: "exact_identifier",
      useExactChannel: true,
      exactTerms: ["https://example.com/spec"],
      reason: "exact_identifier_pattern",
    });

    expect(analyzeQuery("doi:10.1234/abc").exactTerms).toEqual(["10.1234/abc"]);
    expect(analyzeQuery("550e8400-e29b-41d4-a716-446655440000").exactTerms).toEqual([
      "550e8400-e29b-41d4-a716-446655440000",
    ]);
    expect(analyzeQuery("user@example.com").exactTerms).toEqual(["user@example.com"]);
    expect(analyzeQuery("INC-2024-01").exactTerms).toEqual(["INC-2024-01"]);
    expect(analyzeQuery("server 192.168.1.10").exactTerms).toEqual(["192.168.1.10"]);

    for (const query of [
      "https://example.com/spec",
      "10.1234/abc",
      "user@example.com",
      "INC-2024-01",
      "192.168.1.10",
    ]) {
      expect(analyzeQuery(query)).toMatchObject({
        queryType: "exact_identifier",
        useExactChannel: true,
        reason: "exact_identifier_pattern",
      });
    }
  });

  it("routes compact codes with a cue to the exact channel and reason identifier_cue", () => {
    expect(analyzeQuery("what is the error code X9Y8Z7?")).toEqual({
      queryType: "exact_identifier",
      useExactChannel: true,
      exactTerms: ["X9Y8Z7"],
      reason: "identifier_cue",
    });
    expect(analyzeQuery("ticket ABC1234").useExactChannel).toBe(true);
  });

  it("keeps compact codes without a cue and ordinary questions semantic", () => {
    for (const query of [
      "please discuss X9Y8Z7",
      "What is the refund policy?",
      "FY2024 revenue",
      "CY2024 outlook",
      "quarter Q1 2024",
      "look up code FY2024",
      "code MONTH2024",
    ]) {
      expect(analyzeQuery(query)).toEqual({
        queryType: "semantic",
        useExactChannel: false,
        exactTerms: [],
        reason: "default_semantic",
      });
    }
    expect(analyzeQuery("COVID-19 cases")).toEqual({
      queryType: "semantic",
      useExactChannel: false,
      exactTerms: [],
      reason: "default_semantic",
    });
  });

  it("returns at most maxExactTerms deduped terms in appearance order", () => {
    const query =
      "https://example.com/a https://example.com/a 10.1234/abc 550e8400-e29b-41d4-a716-446655440000 user@example.com 192.168.1.10";
    expect(analyzeQuery(query).exactTerms).toEqual([
      "https://example.com/a",
      "10.1234/abc",
      "550e8400-e29b-41d4-a716-446655440000",
      "user@example.com",
    ]);
    expect(analyzeQuery(query, { maxExactTerms: 2 }).exactTerms).toEqual([
      "https://example.com/a",
      "10.1234/abc",
    ]);
  });

  it("treats a strong identifier plus cue compact code as pattern-triggered", () => {
    const plan = analyzeQuery("error code ABC1234 and https://example.com/a");
    expect(plan).toEqual({
      queryType: "exact_identifier",
      useExactChannel: true,
      exactTerms: ["ABC1234", "https://example.com/a"],
      reason: "exact_identifier_pattern",
    });
  });

  it("routes Chinese compact-code queries with zh cues and keeps uncued queries semantic", () => {
    const cues = loadLanguageResource("zh").identifierCues;
    expect(analyzeQuery("订单号 ABC1234 是什么", { cues })).toEqual({
      queryType: "exact_identifier",
      useExactChannel: true,
      exactTerms: ["ABC1234"],
      reason: "identifier_cue",
    });
    expect(analyzeQuery("请介绍 ABC1234", { cues })).toEqual({
      queryType: "semantic",
      useExactChannel: false,
      exactTerms: [],
      reason: "default_semantic",
    });
    expect(analyzeQuery("error code X9Y8Z7", { cues })).toEqual({
      queryType: "semantic",
      useExactChannel: false,
      exactTerms: [],
      reason: "default_semantic",
    });
    expect(analyzeQuery("error code X9Y8Z7").reason).toBe("identifier_cue");
  });

  it("validates maxExactTerms", () => {
    expect(() => analyzeQuery("alpha", { maxExactTerms: 0 })).toThrow(InvalidArgumentError);
    expect(() => analyzeQuery("alpha", { maxExactTerms: 2.5 })).toThrow(InvalidArgumentError);
  });
});
