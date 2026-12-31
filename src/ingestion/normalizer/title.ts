import { compactStructuredIdentifier } from "../../text/identifiers.js";
import { extractBlockBody, isRecord, mapBlockType } from "./payload-text.js";

export function normalizeTitleKey(value: string): string {
  return value.normalize("NFKC").toLowerCase().replace(/\s+/g, " ").trim();
}

function compactTitleKey(value: string): string {
  return value.replace(/\s+/g, "");
}

function isGenericTitleText(
  text: string,
  genericTitlePrefixes: readonly string[],
  repeatedTexts: ReadonlySet<string>,
): boolean {
  const normalized = normalizeTitleKey(text);
  if (normalized.length === 0) return true;
  if (repeatedTexts.has(normalized) || repeatedTexts.has(compactTitleKey(normalized))) return true;
  const compact = compactTitleKey(normalized);
  for (const prefix of genericTitlePrefixes) {
    const normalizedPrefix = normalizeTitleKey(prefix);
    if (normalizedPrefix.length === 0) continue;
    if (
      normalized.startsWith(normalizedPrefix) ||
      compact.startsWith(compactTitleKey(normalizedPrefix))
    ) {
      return true;
    }
  }
  return false;
}

function isIdentifierOnlyTitle(text: string): boolean {
  return compactStructuredIdentifier(text) !== null;
}

function stripFinalExtension(filename: string): string {
  const dotIndex = filename.lastIndexOf(".");
  if (dotIndex <= 0) return filename;
  return filename.slice(0, dotIndex);
}

export function resolveTitle(
  candidates: readonly string[],
  filename: string,
  genericTitlePrefixes: readonly string[],
  repeatedTexts: ReadonlySet<string> = new Set(),
): string {
  const seen = new Set<string>();
  const specific: string[] = [];
  for (const candidate of candidates) {
    const trimmed = candidate.trim();
    if (trimmed.length === 0) continue;
    const key = normalizeTitleKey(trimmed);
    if (seen.has(key)) continue;
    seen.add(key);
    if (isGenericTitleText(trimmed, genericTitlePrefixes, repeatedTexts)) continue;
    specific.push(trimmed);
  }
  if (specific.length === 0) return stripFinalExtension(filename);

  const first = specific[0] ?? stripFinalExtension(filename);
  const identifierIndex = specific.findIndex((candidate) => isIdentifierOnlyTitle(candidate));
  const descriptiveIndex = specific.findIndex((candidate) => !isIdentifierOnlyTitle(candidate));
  if (
    identifierIndex >= 0 &&
    descriptiveIndex >= 0 &&
    Math.abs(identifierIndex - descriptiveIndex) === 1
  ) {
    const identifierCandidate = specific[identifierIndex] ?? first;
    const descriptive = specific[descriptiveIndex] ?? first;
    const identifierKey = compactTitleKey(normalizeTitleKey(identifierCandidate));
    if (!compactTitleKey(normalizeTitleKey(descriptive)).includes(identifierKey)) {
      return `${identifierCandidate} ${descriptive}`;
    }
    return descriptive;
  }
  return (
    specific[
      descriptiveIndex >= 0 ? descriptiveIndex : identifierIndex >= 0 ? identifierIndex : 0
    ] ?? first
  );
}

export interface DocumentTitleContext {
  resolvedTitle: string;
  genericTitleKeys: ReadonlySet<string>;
}

export function resolveDocumentTitle(input: {
  rawPages: unknown[];
  filename: string;
  genericTitlePrefixes: readonly string[];
}): DocumentTitleContext {
  const titleCandidates: string[] = [];
  const asidePages = new Map<string, Set<number>>();
  for (let pageOrdinal = 0; pageOrdinal < input.rawPages.length; pageOrdinal += 1) {
    const rawPage = input.rawPages[pageOrdinal];
    if (!isRecord(rawPage)) continue;
    const rawBlocks = Array.isArray(rawPage.blocks) ? rawPage.blocks : [];
    for (const rawBlock of rawBlocks) {
      if (!isRecord(rawBlock) || typeof rawBlock.type !== "string") continue;
      const type = mapBlockType(rawBlock.type);
      if (type === "title") {
        const candidate = extractBlockBody(rawBlock).trim();
        if (candidate) titleCandidates.push(candidate);
      } else if (type === "aside") {
        const asideText = extractBlockBody(rawBlock).trim();
        if (!asideText) continue;
        const key = normalizeTitleKey(asideText);
        const pagesForText = asidePages.get(key) ?? new Set<number>();
        pagesForText.add(pageOrdinal);
        asidePages.set(key, pagesForText);
      }
    }
  }
  const repeatedTexts = new Set<string>();
  for (const [key, pageSet] of asidePages) {
    if (pageSet.size >= 2) {
      repeatedTexts.add(key);
      repeatedTexts.add(key.replace(/\s+/g, ""));
    }
  }
  const resolvedTitle = resolveTitle(
    titleCandidates,
    input.filename,
    input.genericTitlePrefixes,
    repeatedTexts,
  );
  const genericTitleKeys = new Set<string>();
  for (const candidate of titleCandidates) {
    const key = normalizeTitleKey(candidate);
    const compact = key.replace(/\s+/g, "");
    const genericPrefix = input.genericTitlePrefixes.some((prefix) => {
      const normalizedPrefix = normalizeTitleKey(prefix);
      if (normalizedPrefix.length === 0) return false;
      return (
        key.startsWith(normalizedPrefix) || compact.startsWith(normalizedPrefix.replace(/\s+/g, ""))
      );
    });
    if (genericPrefix || repeatedTexts.has(key) || repeatedTexts.has(compact)) {
      genericTitleKeys.add(key);
    }
  }
  return { resolvedTitle, genericTitleKeys };
}
