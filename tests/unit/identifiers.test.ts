import { describe, expect, it } from "vitest";
import { loadLanguageResource } from "../../src/resources.js";
import { extractExactIdentifiers, hasIdentifierCue } from "../../src/text/identifiers.js";

describe("exact identifier extraction", () => {
  it("extracts http/https URLs and strips trailing punctuation and unbalanced closing brackets", () => {
    expect(extractExactIdentifiers("See https://example.com/path?x=1, then read more.")).toEqual([
      "https://example.com/path?x=1",
    ]);
    expect(extractExactIdentifiers("Read http://docs.example.org/guide).")).toEqual([
      "http://docs.example.org/guide",
    ]);
    expect(extractExactIdentifiers("Link: https://en.wikipedia.org/wiki/Foo_(bar).")).toEqual([
      "https://en.wikipedia.org/wiki/Foo_(bar)",
    ]);
    expect(extractExactIdentifiers("[docs](https://example.com/a)")).toEqual([
      "https://example.com/a",
    ]);
  });

  it("rejects non-http URLs and hosts without a dot", () => {
    expect(extractExactIdentifiers("ftp://example.com/file")).toEqual([]);
    expect(extractExactIdentifiers("http://localhost:8080/path")).toEqual([]);
    expect(extractExactIdentifiers("not a url https://")).toEqual([]);
  });

  it("extracts DOI, UUID, and email values", () => {
    expect(extractExactIdentifiers("doi:10.1234/abc.def.")).toEqual(["10.1234/abc.def"]);
    expect(extractExactIdentifiers("(10.1000/xyz(1))")).toEqual(["10.1000/xyz(1)"]);
    expect(extractExactIdentifiers("10.123/short")).toEqual([]);
    expect(extractExactIdentifiers("id 550e8400-e29b-41d4-a716-446655440000 ok")).toEqual([
      "550e8400-e29b-41d4-a716-446655440000",
    ]);
    expect(extractExactIdentifiers("Contact user.name+tag@example.co.uk.")).toEqual([
      "user.name+tag@example.co.uk",
    ]);
    expect(extractExactIdentifiers("not-an-email foo@bar or a@b.c")).toEqual([]);
  });

  it("extracts structured identifiers and normalizes punctuation and space variants", () => {
    expect(extractExactIdentifiers("YD/T 1258.3-2009")).toEqual(["YD/T 1258.3-2009"]);
    expect(extractExactIdentifiers("YD/T1258.3—2009")).toEqual(["YD/T1258.3-2009"]);
    expect(extractExactIdentifiers("YD_T_2283-2011")).toEqual(["YD_T_2283-2011"]);
    expect(extractExactIdentifiers("SR371-2022")).toEqual(["SR371-2022"]);
    expect(extractExactIdentifiers("ISO 9001:2015")).toEqual(["ISO 9001:2015"]);
    expect(extractExactIdentifiers("ISO 9001")).toEqual(["ISO 9001"]);
    for (const negative of [
      "COVID-19",
      "COVID 19",
      "FY2024",
      "ABC1234",
      "TABLE 2",
      "PAGE 10",
      "CHAPTER 5",
      "SEP 2024",
      "Q1",
    ]) {
      expect(extractExactIdentifiers(negative), negative).toEqual([]);
    }
  });

  it("extracts uppercase separated codes with digits but rejects period prefixes", () => {
    expect(extractExactIdentifiers("Refs: ABC-123, SKU_45X and ISO_9001.")).toEqual([
      "ABC-123",
      "SKU_45X",
      "ISO_9001",
    ]);
    expect(extractExactIdentifiers("lower abc-123 ignored")).toEqual([]);
    expect(extractExactIdentifiers("pure letters ABC-DEF ignored")).toEqual([]);
    expect(
      extractExactIdentifiers(
        "FY-2024 CY-2024 Q1-2024 H1-2024 MONTH-12 WEEK-3 YEAR-2024 PRE-2025 BEGINNING-2024 OF-2025 IN-2025",
      ),
    ).toEqual([]);
    expect(extractExactIdentifiers("COVID-19 cases")).toEqual([]);
  });

  it("extracts IPv4 addresses with node:net validation", () => {
    expect(extractExactIdentifiers("host 192.168.1.10:8080")).toEqual(["192.168.1.10"]);
    expect(extractExactIdentifiers("invalid 999.1.1.1 and 1.2.3")).toEqual([]);
  });

  it("extracts compact alphanumeric codes only when an identifier cue is present", () => {
    expect(extractExactIdentifiers("please look up ticket ABC1234")).toEqual(["ABC1234"]);
    expect(extractExactIdentifiers("error code: x9y8z7")).toEqual(["x9y8z7"]);
    expect(extractExactIdentifiers("reference number ZX9Q2")).toEqual(["ZX9Q2"]);
    expect(extractExactIdentifiers("form number A1B2C3")).toEqual(["A1B2C3"]);
    expect(extractExactIdentifiers("ABC1234")).toEqual([]);
    expect(extractExactIdentifiers("code ABCDEF")).toEqual([]);
    expect(extractExactIdentifiers("code 123456")).toEqual([]);
  });

  it("rejects period prefixes for compact codes even with cues", () => {
    expect(
      extractExactIdentifiers("code FY2024 CY2024 MONTH2024 WEEK12 YEAR2024 PRE2025 BEGINNING2026"),
    ).toEqual([]);
  });

  it("dedupes while preserving first appearance order and enforces maxTerms", () => {
    const text =
      "https://example.com https://example.com foo@example.com 550e8400-e29b-41d4-a716-446655440000 10.1234/xyz 192.168.0.1";
    expect(extractExactIdentifiers(text)).toEqual([
      "https://example.com",
      "foo@example.com",
      "550e8400-e29b-41d4-a716-446655440000",
      "10.1234/xyz",
    ]);
    expect(extractExactIdentifiers(text, { maxTerms: 2 })).toEqual([
      "https://example.com",
      "foo@example.com",
    ]);
    expect(
      extractExactIdentifiers("ZZ9999 and https://example.com for code", { maxTerms: 4 }),
    ).toEqual(["ZZ9999", "https://example.com"]);
    expect(extractExactIdentifiers("https://example.com/a/ABC1234 code")).toEqual([
      "https://example.com/a/ABC1234",
    ]);
  });

  it("supports language-specific Chinese cues and requires a cue for compact codes", () => {
    const en = loadLanguageResource("en").identifierCues;
    const zh = loadLanguageResource("zh").identifierCues;
    expect(extractExactIdentifiers("编号 ABC1234", { cues: zh })).toEqual(["ABC1234"]);
    expect(extractExactIdentifiers("订单号 A1B2C3", { cues: zh })).toEqual(["A1B2C3"]);
    expect(extractExactIdentifiers("请介绍 ABC1234", { cues: zh })).toEqual([]);
    expect(hasIdentifierCue("工单号 ABC1234", zh)).toBe(true);
    expect(hasIdentifierCue("请介绍 ABC1234", zh)).toBe(false);
    expect(hasIdentifierCue("error code X1", zh)).toBe(false);
    expect(extractExactIdentifiers("编号 FY2024", { cues: zh })).toEqual([]);
    expect(extractExactIdentifiers("error code X9Y8Z7", { cues: en })).toEqual(["X9Y8Z7"]);
    expect(
      extractExactIdentifiers("code ABC1234", {
        cues: { simpleCueWords: [], phraseCuePatterns: [], periodPrefixes: [] },
      }),
    ).toEqual([]);
  });

  it("reports identifier cues without matching substrings", () => {
    expect(hasIdentifierCue("error code X1")).toBe(true);
    expect(hasIdentifierCue("reference number 42")).toBe(true);
    expect(hasIdentifierCue("ticket opened")).toBe(true);
    expect(hasIdentifierCue("what is the weather today")).toBe(false);
    expect(hasIdentifierCue("valid sentence")).toBe(false);
  });

  it("validates maxTerms", () => {
    expect(() => extractExactIdentifiers("https://example.com", { maxTerms: 0 })).toThrow();
    expect(() => extractExactIdentifiers("https://example.com", { maxTerms: 1.5 })).toThrow();
  });
});
