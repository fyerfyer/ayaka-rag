import { extractStructuredIdentifierKeys } from "./identifiers.js";
import { normalizeSearchSurface, normalizeSearchText } from "./normalize.js";

const CJK_CHAR = /^\p{Script=Han}$/u;
const WORD_CHAR = /^[\p{L}\p{N}]$/u;
const CJK_SEGMENTER = new Intl.Segmenter("zh", { granularity: "word" });
const MIXED_CJK_REFERENCE_RE = /\p{Script=Han}(?:[A-Za-z]+|\d{1,3})(?![A-Za-z0-9])/gu;

const normalizedStopwordCache = new WeakMap<ReadonlySet<string>, ReadonlySet<string>>();

function tokenizeNormalized(normalized: string): string[] {
  const tokens: string[] = [];
  let cjkRun: string[] = [];
  let word = "";

  const flushWord = (): void => {
    if (word.length > 0) {
      tokens.push(word);
      word = "";
    }
  };

  const flushCjk = (): void => {
    if (cjkRun.length === 1) {
      tokens.push(cjkRun[0] ?? "");
    } else if (cjkRun.length > 1) {
      for (let index = 0; index + 1 < cjkRun.length; index += 1) {
        tokens.push(`${cjkRun[index] ?? ""}${cjkRun[index + 1] ?? ""}`);
      }
    }
    cjkRun = [];
  };

  for (const char of normalized) {
    if (CJK_CHAR.test(char)) {
      flushWord();
      cjkRun.push(char);
    } else if (WORD_CHAR.test(char)) {
      flushCjk();
      word += char;
    } else {
      flushWord();
      flushCjk();
    }
  }
  flushWord();
  flushCjk();
  return tokens;
}

function extractMixedCjkReferences(normalized: string): string[] {
  const tokens: string[] = [];
  for (const match of normalized.matchAll(MIXED_CJK_REFERENCE_RE)) {
    tokens.push(match[0]);
  }
  return tokens;
}

function tokenizeSearchText(normalized: string, structuredKeys: readonly string[]): string[] {
  const tokens = tokenizeNormalized(normalized);
  const mixed = extractMixedCjkReferences(normalized);
  if (mixed.length > 0) tokens.push(...mixed);
  if (structuredKeys.length > 0) tokens.push(...structuredKeys);
  return tokens;
}

export function prepareLexicalText(text: string): string {
  const surface = normalizeSearchSurface(text);
  return tokenizeSearchText(surface.toLowerCase(), extractStructuredIdentifierKeys(surface)).join(
    " ",
  );
}

export function prepareLexicalPhrase(text: string): string[] {
  return tokenizeNormalized(normalizeSearchText(text));
}

function normalizeStopword(value: string): string {
  return value.normalize("NFKC").toLowerCase().trim();
}

function normalizedStopwords(input: ReadonlySet<string>): ReadonlySet<string> {
  const cached = normalizedStopwordCache.get(input);
  if (cached !== undefined) return cached;
  const normalized = new Set<string>();
  for (const stopword of input) {
    const value = normalizeStopword(stopword);
    if (value.length > 0) normalized.add(value);
  }
  normalizedStopwordCache.set(input, normalized);
  return normalized;
}

function stripCjkStopwordSegments(text: string, stopwords: ReadonlySet<string>): string {
  if (stopwords.size === 0) return text;
  const normalized = normalizeSearchText(text);
  let output = "";
  let hanRun = "";

  const flushHanRun = (): void => {
    if (hanRun.length === 0) return;
    for (const { segment } of CJK_SEGMENTER.segment(hanRun)) {
      if (stopwords.has(normalizeStopword(segment))) {
        output += " ";
      } else {
        output += segment;
      }
    }
    hanRun = "";
  };

  for (const char of normalized) {
    if (CJK_CHAR.test(char)) {
      hanRun += char;
    } else {
      flushHanRun();
      output += char;
    }
  }
  flushHanRun();
  return output;
}

export function prepareLexicalQuery(
  query: string,
  options?: { stopwords?: ReadonlySet<string> },
): string[] {
  const stopwords = options?.stopwords ? normalizedStopwords(options.stopwords) : new Set<string>();
  const surface = normalizeSearchSurface(query);
  const normalizedQuery = normalizeSearchText(query);
  const queryText =
    stopwords.size === 0 ? normalizedQuery : stripCjkStopwordSegments(normalizedQuery, stopwords);
  const structuredKeys = extractStructuredIdentifierKeys(surface);

  const seen = new Set<string>();
  const result: string[] = [];
  for (const token of tokenizeSearchText(queryText, structuredKeys)) {
    if (stopwords.has(token) || seen.has(token)) continue;
    seen.add(token);
    result.push(token);
  }
  return result;
}
