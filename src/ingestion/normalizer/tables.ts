import {
  extractHtmlTableCaption,
  type ParsedTableGrid,
  parseHtmlTable,
  parseMarkdownTable,
} from "../tables/index.js";
import { extractDeepText, isRecord } from "./payload-text.js";

const HTML_SEARCH_KEYS = [
  "html",
  "table_html",
  "table_body",
  "content",
  "blocks",
  "lines",
  "spans",
  "children",
] as const;

const HTML_SKIP_KEYS = new Set(["image_source", "image_base64", "image_path", "image_url"]);

function findHtmlString(value: unknown): string | null {
  if (typeof value === "string") return /<table/i.test(value) ? value : null;
  if (Array.isArray(value)) {
    for (const item of value) {
      const found = findHtmlString(item);
      if (found) return found;
    }
    return null;
  }
  if (isRecord(value)) {
    for (const key of HTML_SEARCH_KEYS) {
      if (value[key] === undefined) continue;
      const found = findHtmlString(value[key]);
      if (found) return found;
    }
    for (const [key, child] of Object.entries(value)) {
      if ((HTML_SEARCH_KEYS as readonly string[]).includes(key)) continue;
      if (HTML_SKIP_KEYS.has(key)) continue;
      const found = findHtmlString(child);
      if (found) return found;
    }
  }
  return null;
}

function collectMarkdownCandidates(
  primary: Record<string, unknown>,
  aux: Record<string, unknown> | null,
): string[] {
  const candidates: string[] = [];
  const pushStringValues = (value: unknown) => {
    if (typeof value === "string") {
      candidates.push(value);
    } else if (Array.isArray(value)) {
      for (const item of value) pushStringValues(item);
    } else if (isRecord(value)) {
      if (value.content !== undefined) pushStringValues(value.content);
      if (typeof value.text === "string") candidates.push(value.text);
    }
  };

  for (const source of [primary, aux]) {
    if (!source) continue;
    pushStringValues(source.markdown);
    pushStringValues(source.table_markdown);
  }
  for (const source of [primary, aux]) {
    if (!source) continue;
    if (typeof source.content === "string") {
      candidates.push(source.content);
    } else if (source.content !== undefined) {
      const extracted = extractDeepText(source.content);
      if (extracted) candidates.push(extracted);
    }
  }
  return candidates;
}

export function resolveTable(
  primary: Record<string, unknown>,
  aux: Record<string, unknown> | null,
): { grid: ParsedTableGrid | null; html: string; markdown: string; caption: string } {
  const htmlCandidate = (aux ? findHtmlString(aux) : null) ?? findHtmlString(primary);
  let grid: ParsedTableGrid | null = null;
  let html = "";
  let caption = "";
  if (htmlCandidate) {
    const parsed = parseHtmlTable(htmlCandidate);
    if (parsed) {
      grid = parsed;
      html = htmlCandidate;
      caption = extractHtmlTableCaption(htmlCandidate);
    }
  }

  let markdown = "";
  let markdownGrid: ParsedTableGrid | null = null;
  for (const candidate of collectMarkdownCandidates(primary, aux)) {
    const parsed = parseMarkdownTable(candidate);
    if (parsed) {
      markdown = candidate;
      markdownGrid = parsed;
      break;
    }
  }

  if (!grid && markdownGrid) grid = markdownGrid;
  return { grid, html, markdown, caption };
}

export function gridToText(grid: ParsedTableGrid): string {
  return grid.rows.map((row) => row.map((cell) => cell.text).join(" | ")).join("\n");
}
