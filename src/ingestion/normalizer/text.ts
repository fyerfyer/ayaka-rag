const BLOCK_TYPE_MAP = new Map<string, string>([
  ["doc_title", "title"],
  ["title", "title"],
  ["paragraph_title", "heading"],
  ["text", "text"],
  ["list", "list"],
  ["list_item", "list"],
  ["table", "table"],
  ["image", "image"],
  ["chart", "image"],
  ["figure", "image"],
  ["formula", "formula"],
  ["equation", "formula"],
  ["interline_equation", "formula"],
  ["aside_text", "aside"],
  ["page_header", "aside"],
  ["page_footer", "aside"],
  ["page_number", "page_number"],
  ["footnote", "footnote"],
  ["code", "code"],
]);

const TABLE_CAPTION_KEYS = ["captions", "caption", "table_caption"] as const;
const TABLE_FOOTNOTE_KEYS = ["footnotes", "footnote", "table_footnote"] as const;
const IMAGE_CAPTION_KEYS = ["captions", "caption", "image_caption"] as const;
const IMAGE_FOOTNOTE_KEYS = ["footnotes", "footnote", "image_footnote"] as const;

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function uniqueNonEmpty(values: readonly string[]): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const value of values) {
    const trimmed = value.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    result.push(trimmed);
  }
  return result;
}

function extractText(value: unknown): string {
  if (typeof value === "string") return value.trim();
  if (typeof value === "number") return Number.isFinite(value) ? String(value) : "";
  if (Array.isArray(value)) {
    return value
      .map((item) => extractText(item))
      .filter((part) => part.length > 0)
      .join("\n")
      .trim();
  }
  if (isRecord(value)) {
    if (value.content !== undefined) {
      const contentText = extractText(value.content);
      if (contentText) return contentText;
    }
    if (value.hyperlink !== undefined) {
      const hyperlink = value.hyperlink;
      if (typeof hyperlink === "string") return hyperlink.trim();
      if (isRecord(hyperlink)) {
        if (hyperlink.content !== undefined) {
          const hyperlinkText = extractText(hyperlink.content);
          if (hyperlinkText) return hyperlinkText;
        }
        if (typeof hyperlink.url === "string") return hyperlink.url.trim();
      }
    }
    if (value.text !== undefined) {
      const textValue = extractText(value.text);
      if (textValue) return textValue;
    }
    if (typeof value.url === "string") return value.url.trim();
  }
  return "";
}

export function extractDeepText(value: unknown): string {
  const direct = extractText(value);
  if (direct) return direct;
  if (Array.isArray(value)) {
    return value
      .map((item) => extractDeepText(item))
      .filter((part) => part.length > 0)
      .join("\n")
      .trim();
  }
  if (isRecord(value)) {
    for (const key of ["blocks", "lines", "spans", "children", "content", "text"]) {
      if (value[key] === undefined) continue;
      const text = extractDeepText(value[key]);
      if (text) return text;
    }
  }
  return "";
}

export function extractBlockBody(block: Record<string, unknown>): string {
  if (block.content !== undefined) return extractText(block.content);
  if (block.text !== undefined) return extractText(block.text);
  return "";
}

function extractTextList(value: unknown): string[] {
  if (value === null || value === undefined) return [];
  if (typeof value === "string") {
    const trimmed = value.trim();
    return trimmed ? [trimmed] : [];
  }
  if (typeof value === "number") return Number.isFinite(value) ? [String(value)] : [];
  if (Array.isArray(value)) {
    return value.flatMap((item) => extractTextList(item));
  }
  if (isRecord(value)) {
    const text = value.content !== undefined ? extractText(value.content) : extractText(value);
    return text ? [text] : [];
  }
  return [];
}

function collectTextFields(block: Record<string, unknown>, keys: readonly string[]): string[] {
  const result: string[] = [];
  for (const key of keys) {
    if (block[key] !== undefined) result.push(...extractTextList(block[key]));
  }
  return result;
}

function collectAuxChildNotes(block: Record<string, unknown>): {
  captions: string[];
  footnotes: string[];
} {
  const captions: string[] = [];
  const footnotes: string[] = [];
  const children = Array.isArray(block.blocks)
    ? block.blocks
    : Array.isArray(block.children)
      ? block.children
      : [];
  for (const child of children) {
    if (!isRecord(child)) continue;
    const childType = typeof child.type === "string" ? child.type.toLowerCase() : "";
    const isCaption = childType.includes("caption");
    const isFootnote = childType.includes("footnote");
    if (!isCaption && !isFootnote) continue;
    const text =
      extractDeepText(child.content) ||
      extractDeepText(child.text) ||
      extractDeepText(child.blocks) ||
      extractDeepText(child.spans);
    if (!text) continue;
    if (isCaption) captions.push(text);
    else footnotes.push(text);
  }
  return { captions, footnotes };
}

export function collectTableNotes(
  primary: Record<string, unknown>,
  aux: Record<string, unknown> | null,
): { captions: string[]; footnotes: string[] } {
  const captions = [...collectTextFields(primary, TABLE_CAPTION_KEYS)];
  const footnotes = [...collectTextFields(primary, TABLE_FOOTNOTE_KEYS)];
  if (aux) {
    captions.push(...collectTextFields(aux, TABLE_CAPTION_KEYS));
    footnotes.push(...collectTextFields(aux, TABLE_FOOTNOTE_KEYS));
    const childNotes = collectAuxChildNotes(aux);
    captions.push(...childNotes.captions);
    footnotes.push(...childNotes.footnotes);
  }
  return {
    captions: uniqueNonEmpty(captions),
    footnotes: uniqueNonEmpty(footnotes),
  };
}

export function collectImageNotes(block: Record<string, unknown>): {
  captions: string[];
  footnotes: string[];
} {
  return {
    captions: uniqueNonEmpty(collectTextFields(block, IMAGE_CAPTION_KEYS)),
    footnotes: uniqueNonEmpty(collectTextFields(block, IMAGE_FOOTNOTE_KEYS)),
  };
}

export function readPageIndex(record: Record<string, unknown>): number | null {
  const value = record.page_idx;
  if (typeof value === "number" && Number.isInteger(value) && value >= 0) return value;
  return null;
}

export function readBbox(value: unknown): number[] | null {
  if (!Array.isArray(value) || value.length !== 4) return null;
  const numbers: number[] = [];
  for (const item of value) {
    if (typeof item !== "number" || !Number.isFinite(item)) return null;
    numbers.push(item);
  }
  return numbers;
}

export function readLevel(value: unknown, fallback: number): number {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  return fallback;
}

export function mapBlockType(rawType: string): string {
  return BLOCK_TYPE_MAP.get(rawType) ?? rawType;
}

function stripFinalExtension(filename: string): string {
  const dotIndex = filename.lastIndexOf(".");
  if (dotIndex <= 0) return filename;
  return filename.slice(0, dotIndex);
}

import { compactStructuredIdentifier } from "../../text/identifiers.js";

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

export function collectPageSizes(
  payload: Record<string, unknown> | null | undefined,
): Map<number, { width: number | null; height: number | null }> {
  const sizes = new Map<number, { width: number | null; height: number | null }>();
  if (!payload) return sizes;
  const extensions = isRecord(payload.extensions) ? payload.extensions : null;
  const layout =
    extensions && isRecord(extensions.docvortex_layout) ? extensions.docvortex_layout : null;
  const layoutPages = layout && Array.isArray(layout.pages) ? layout.pages : [];
  for (const layoutPage of layoutPages) {
    if (!isRecord(layoutPage)) continue;
    const pageIdx = readPageIndex(layoutPage);
    if (pageIdx === null) continue;
    const width =
      typeof layoutPage.width_pt === "number" && Number.isFinite(layoutPage.width_pt)
        ? layoutPage.width_pt
        : null;
    const height =
      typeof layoutPage.height_pt === "number" && Number.isFinite(layoutPage.height_pt)
        ? layoutPage.height_pt
        : null;
    sizes.set(pageIdx, { width, height });
  }
  return sizes;
}

export function collectAuxTableBlocks(
  aux: Record<string, unknown> | null,
): Map<number, Record<string, unknown>[]> {
  const result = new Map<number, Record<string, unknown>[]>();
  if (!aux) return result;

  const pushBlock = (pageIdx: number, block: Record<string, unknown>) => {
    if (typeof block.type !== "string") return;
    if (mapBlockType(block.type) !== "table") return;
    const list = result.get(pageIdx);
    if (list) list.push(block);
    else result.set(pageIdx, [block]);
  };

  const pages = Array.isArray(aux.pages) ? aux.pages : [];
  for (const rawPage of pages) {
    if (!isRecord(rawPage)) continue;
    const pageIdx = readPageIndex(rawPage);
    if (pageIdx === null || !Array.isArray(rawPage.blocks)) continue;
    for (const rawBlock of rawPage.blocks) {
      if (isRecord(rawBlock)) pushBlock(pageIdx, rawBlock);
    }
  }

  if (pages.length === 0 && Array.isArray(aux.blocks)) {
    for (const rawBlock of aux.blocks) {
      if (!isRecord(rawBlock)) continue;
      const pageIdx = readPageIndex(rawBlock);
      if (pageIdx === null) continue;
      pushBlock(pageIdx, rawBlock);
    }
  }

  return result;
}

export function firstNonEmptyString(...values: unknown[]): string | undefined {
  for (const value of values) {
    if (typeof value === "string" && value.trim().length > 0) return value;
  }
  return undefined;
}
