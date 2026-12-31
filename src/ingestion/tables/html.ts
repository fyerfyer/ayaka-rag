import * as cheerio from "cheerio";
import { collapseWhitespace, parseSpan } from "./coverage.js";
import { finalizeGrid } from "./finalize.js";
import type { ParsedTableGrid, ParsedTableGridCell } from "./types.js";

export function extractHtmlTableCaption(html: string): string {
  if (!/<caption/i.test(html)) return "";
  const $ = cheerio.load(html);
  const caption = $("caption").first();
  if (caption.length === 0) return "";
  return collapseWhitespace(caption.text());
}

export function parseHtmlTable(html: string): ParsedTableGrid | null {
  const $ = cheerio.load(html);
  const cells: ParsedTableGridCell[] = [];
  const occupied = new Set<string>();
  let rowIndex = 0;

  for (const tr of $("tr").toArray()) {
    const cellElements = $(tr).children("th, td").toArray();
    if (cellElements.length === 0) continue;

    let colCursor = 0;

    for (const cellElement of cellElements) {
      while (occupied.has(`${rowIndex}:${colCursor}`)) colCursor += 1;

      const $cell = $(cellElement);
      const explicitHeader =
        $cell.is("th") || $cell.closest("thead").length > 0 || $cell.attr("scope") !== undefined;
      const rowSpan = parseSpan($cell.attr("rowspan"));
      const colSpan = parseSpan($cell.attr("colspan"));
      const text = collapseWhitespace($cell.text());

      const cell: ParsedTableGridCell = {
        rowIndex,
        colIndex: colCursor,
        rowSpan,
        colSpan,
        text,
        isHeader: explicitHeader,
        explicitHeader,
      };
      cells.push(cell);

      for (let r = rowIndex; r < rowIndex + rowSpan; r += 1) {
        for (let c = colCursor; c < colCursor + colSpan; c += 1) {
          occupied.add(`${r}:${c}`);
        }
      }
      colCursor += colSpan;
    }

    rowIndex += 1;
  }

  return finalizeGrid(cells);
}
