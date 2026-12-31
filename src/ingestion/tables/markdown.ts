import { marked } from "marked";
import { collapseWhitespace } from "./coverage.js";
import { finalizeGrid } from "./finalize.js";
import type { ParsedTableGrid, ParsedTableGridCell } from "./types.js";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

interface MarkdownTableTokenLike {
  type: "table";
  header: unknown[];
  rows: unknown[][];
}

function isMarkdownTableToken(value: unknown): value is MarkdownTableTokenLike {
  return (
    isRecord(value) &&
    value.type === "table" &&
    Array.isArray(value.header) &&
    Array.isArray(value.rows)
  );
}

function findTableToken(tokens: unknown[]): MarkdownTableTokenLike | null {
  for (const token of tokens) {
    if (isMarkdownTableToken(token)) return token;
  }
  for (const token of tokens) {
    if (!isRecord(token)) continue;
    const nested = token.tokens;
    if (Array.isArray(nested)) {
      const found = findTableToken(nested);
      if (found) return found;
    }
  }
  return null;
}

function markdownCellText(cell: unknown): string {
  if (typeof cell === "string") return collapseWhitespace(cell);
  if (typeof cell === "number") return String(cell);
  if (isRecord(cell)) {
    if (typeof cell.text === "string") return collapseWhitespace(cell.text);
    if (Array.isArray(cell.tokens)) {
      const parts: string[] = [];
      for (const token of cell.tokens) {
        if (isRecord(token) && typeof token.text === "string") parts.push(token.text);
        else if (isRecord(token) && typeof token.raw === "string") parts.push(token.raw);
      }
      if (parts.length > 0) return collapseWhitespace(parts.join(""));
    }
    if (typeof cell.raw === "string") return collapseWhitespace(cell.raw);
  }
  return "";
}

export function parseMarkdownTable(markdown: string): ParsedTableGrid | null {
  const tokens: unknown[] = marked.lexer(markdown);
  const table = findTableToken(tokens);
  if (!table) return null;

  const cells: ParsedTableGridCell[] = [];
  let rowIndex = 0;

  const pushRow = (rawCells: unknown[], isHeader: boolean) => {
    for (let colIndex = 0; colIndex < rawCells.length; colIndex += 1) {
      cells.push({
        rowIndex,
        colIndex,
        rowSpan: 1,
        colSpan: 1,
        text: markdownCellText(rawCells[colIndex]),
        isHeader,
        explicitHeader: isHeader,
      });
    }
    rowIndex += 1;
  };

  if (table.header.length > 0) {
    pushRow(table.header, true);
  }
  for (const row of table.rows) {
    pushRow(row, false);
  }

  return finalizeGrid(cells);
}
