import type { Block } from "../adapters.js";
import type { Table, TableCell } from "../contracts/documents.js";
import type { ChunkType } from "../contracts/retrieval.js";

export interface ChunkDraft {
  chunkType: ChunkType;
  text: string;
  pageStart: number;
  pageEnd: number;
  sectionPath: string[];
  blockIds: string[];
  tableId: string | null;
  cellIds: string[];
  rowIndex: number | null;
  headerPath: string[];
  unit: string;
  metadata: Record<string, unknown>;
}

export interface TableProjectionLabels {
  columnsLabel: string;
  rowsLabel: string;
  notesLabel: string;
  columnFallbackPrefix: string;
}

export const DEFAULT_TABLE_PROJECTION_LABELS: TableProjectionLabels = {
  columnsLabel: "columns",
  rowsLabel: "rows",
  notesLabel: "notes",
  columnFallbackPrefix: "col",
};

export interface TableProjectionConfig {
  strategy: "schema_row_cell";
  schemaMaxChars: number;
  rowMaxChars: number;
  cellMaxChars: number;
  maxRowsPerTable: number;
  maxCellsPerTable: number;
}

export interface BuildTableProjectionInput {
  documentTitle?: string;
  blocks: Block[];
  tables: Table[];
  cells: TableCell[];
  config: TableProjectionConfig;
  labels?: TableProjectionLabels;
}

function uniqueNonEmpty(values: readonly string[]): string[] {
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

function dedupePreservingRaw(values: readonly string[]): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const value of values) {
    const key = value.trim();
    if (!key || seen.has(key)) continue;
    seen.add(key);
    result.push(value);
  }
  return result;
}

function truncateToBudget(text: string, maxChars: number): { text: string; truncated: boolean } {
  if (text.length <= maxChars) return { text, truncated: false };
  return { text: text.slice(0, maxChars).trim(), truncated: true };
}

function compareCells(left: TableCell, right: TableCell): number {
  if (left.rowIndex !== right.rowIndex) return left.rowIndex - right.rowIndex;
  if (left.colIndex !== right.colIndex) return left.colIndex - right.colIndex;
  if (left.id < right.id) return -1;
  if (left.id > right.id) return 1;
  return 0;
}

function compareRowCells(left: TableCell, right: TableCell): number {
  if (left.colIndex !== right.colIndex) return left.colIndex - right.colIndex;
  if (left.rowIndex !== right.rowIndex) return left.rowIndex - right.rowIndex;
  if (left.id < right.id) return -1;
  if (left.id > right.id) return 1;
  return 0;
}

function buildRowCoverage(table: Table, cells: TableCell[]): TableCell[][] {
  const nRows = Math.max(0, table.nRows);
  const rows: TableCell[][] = Array.from({ length: nRows }, () => []);
  for (const cell of cells) {
    const startRow = Math.max(0, cell.rowIndex);
    const endRow = Math.min(nRows, cell.rowIndex + Math.max(1, cell.rowSpan));
    for (let rowIndex = startRow; rowIndex < endRow; rowIndex += 1) {
      rows[rowIndex]?.push(cell);
    }
  }
  return rows.map((row) => {
    const seen = new Set<string>();
    return row
      .filter((cell) => {
        if (seen.has(cell.id)) return false;
        seen.add(cell.id);
        return true;
      })
      .sort(compareRowCells);
  });
}

function tableHeadingContext(sectionPath: readonly string[], documentTitle: string): string {
  const titleKey = documentTitle.trim();
  for (let index = sectionPath.length - 1; index >= 0; index -= 1) {
    const heading = sectionPath[index]?.trim() ?? "";
    if (!heading) continue;
    if (titleKey && heading === titleKey) continue;
    return heading;
  }
  return "";
}

function colLabel(cell: TableCell): string {
  return cell.colHeaderPath.join(" > ");
}

function rowLabelFor(table: Table, rowCells: TableCell[]): string {
  const ordered = [...rowCells].sort(compareRowCells);
  const headerLabels = ordered
    .filter(
      (cell) => cell.isHeader && cell.colIndex < table.headerCols && cell.text.trim().length > 0,
    )
    .map((cell) => cell.text.trim());
  const direct = uniqueNonEmpty(headerLabels);
  if (direct.length > 0) return direct.join(" | ");
  const pathLabels = uniqueNonEmpty(ordered.map((cell) => cell.rowHeaderPath.join(" > ")));
  return pathLabels.join(" | ");
}

function isQualifyingRowCell(table: Table, cell: TableCell): boolean {
  return !cell.isHeader && cell.colIndex >= table.headerCols && cell.text.trim().length > 0;
}

function dataCellLabel(cell: TableCell, labels: TableProjectionLabels): string {
  const label = colLabel(cell);
  return label.length > 0 ? label : `${labels.columnFallbackPrefix}${cell.colIndex}`;
}

export function buildTableProjectionChunks(input: BuildTableProjectionInput): ChunkDraft[] {
  const { config } = input;
  const labels = input.labels ?? DEFAULT_TABLE_PROJECTION_LABELS;
  const blocksById = new Map(input.blocks.map((block) => [block.id, block]));
  const cellsByTable = new Map<string, TableCell[]>();
  for (const cell of input.cells) {
    const list = cellsByTable.get(cell.tableId);
    if (list) list.push(cell);
    else cellsByTable.set(cell.tableId, [cell]);
  }
  const tables = [...input.tables].sort((left, right) => {
    if (left.pageIndex !== right.pageIndex) return left.pageIndex - right.pageIndex;
    if (left.id < right.id) return -1;
    if (left.id > right.id) return 1;
    return 0;
  });

  const drafts: ChunkDraft[] = [];
  const documentTitle = (input.documentTitle ?? "").trim();

  for (const table of tables) {
    const rawCells = cellsByTable.get(table.id) ?? [];
    const cells = [...rawCells].sort(compareCells);
    const block = blocksById.get(table.blockId);
    const sectionPath = [...(block?.sectionPath ?? [])];
    const heading = tableHeadingContext(sectionPath, documentTitle);
    const coverageRows = buildRowCoverage(table, cells);
    const page = table.pageIndex;
    const base = {
      pageStart: page,
      pageEnd: page,
      sectionPath: [...sectionPath],
      blockIds: [table.blockId],
      tableId: table.id,
      unit: "",
    };

    const dataRows = new Map<number, TableCell[]>();
    for (const cell of cells) {
      if (!dataRows.has(cell.rowIndex)) dataRows.set(cell.rowIndex, []);
      dataRows.get(cell.rowIndex)?.push(cell);
    }
    const qualifyingRowIndexes = [...dataRows.entries()]
      .filter(([, rowCells]) => rowCells.some((cell) => isQualifyingRowCell(table, cell)))
      .map(([rowIndex]) => rowIndex)
      .sort((left, right) => left - right);
    const projectedRowIndexes = qualifyingRowIndexes.slice(0, config.maxRowsPerTable);

    let emittedCells = 0;

    const headerCellIds = uniqueNonEmpty(
      cells.filter((cell) => cell.isHeader).map((cell) => cell.id),
    );
    const dataColumnLabels = uniqueNonEmpty(
      cells
        .filter((cell) => !cell.isHeader && cell.colIndex >= table.headerCols)
        .map((cell) => colLabel(cell)),
    );
    const columnLabels = (
      dataColumnLabels.length > 0
        ? dataColumnLabels
        : uniqueNonEmpty(
            cells
              .filter((cell) => cell.isHeader && cell.colIndex >= table.headerCols)
              .map((cell) => cell.text),
          )
    ).slice(0, 40);
    const rowLabels = uniqueNonEmpty(
      qualifyingRowIndexes.map((rowIndex) =>
        rowLabelFor(table, coverageRows[rowIndex] ?? dataRows.get(rowIndex) ?? []),
      ),
    ).slice(0, 80);
    if (rowLabels.length === 0) {
      rowLabels.push(
        ...uniqueNonEmpty(
          cells
            .filter((cell) => cell.isHeader && cell.colIndex < table.headerCols)
            .map((cell) => cell.text),
        ).slice(0, 80),
      );
    }
    const notes = table.footnotes.filter((note) => note.trim().length > 0).slice(0, 8);
    const caption = table.caption;

    const hasSchemaText =
      caption.trim().length > 0 ||
      columnLabels.length > 0 ||
      rowLabels.length > 0 ||
      notes.length > 0;
    if (hasSchemaText) {
      const rawPieces: string[] = [];
      if (documentTitle) rawPieces.push(documentTitle);
      if (caption.trim()) rawPieces.push(caption);
      if (heading) rawPieces.push(heading);
      if (columnLabels.length > 0) {
        rawPieces.push(`${labels.columnsLabel}: ${columnLabels.join(" | ")}`);
      }
      if (rowLabels.length > 0) rawPieces.push(`${labels.rowsLabel}: ${rowLabels.join(" | ")}`);
      if (notes.length > 0) rawPieces.push(`${labels.notesLabel}: ${notes.join(" | ")}`);
      const text = dedupePreservingRaw(rawPieces).join(" | ");
      if (text.length > 0) {
        const budgeted = truncateToBudget(text, config.schemaMaxChars);
        drafts.push({
          ...base,
          chunkType: "table_schema",
          text: budgeted.text,
          cellIds: [...headerCellIds],
          rowIndex: null,
          headerPath: uniqueNonEmpty(cells.map((cell) => colLabel(cell))).slice(0, 20),
          metadata: {
            projection: "table_schema",
            tableId: table.id,
            ...(budgeted.truncated ? { truncated: true } : {}),
          },
        });
      }
    }

    for (const rowIndex of projectedRowIndexes) {
      const rowCells = coverageRows[rowIndex] ?? dataRows.get(rowIndex) ?? [];
      const rowLabel = rowLabelFor(table, rowCells);
      const rowDataCells = rowCells.filter((cell) => isQualifyingRowCell(table, cell));
      const rowHeaderColumnCells = rowCells.filter(
        (cell) => !cell.isHeader && cell.colIndex >= table.headerCols,
      );
      const lineEntries: Array<{ line: string; cell: TableCell | null }> = [];
      if (caption.trim()) lineEntries.push({ line: caption, cell: null });
      if (heading) lineEntries.push({ line: heading, cell: null });
      if (rowLabel) lineEntries.push({ line: rowLabel, cell: null });
      for (const cell of rowDataCells) {
        lineEntries.push({ line: `${dataCellLabel(cell, labels)}: ${cell.text}`, cell });
      }
      const seenMetadataLines = new Set<string>();
      const seenCellIds = new Set<string>();
      const uniqueEntries: Array<{ line: string; cell: TableCell | null }> = [];
      for (const entry of lineEntries) {
        const key = entry.line.trim();
        if (!key) continue;
        if (entry.cell === null) {
          if (seenMetadataLines.has(key)) continue;
          seenMetadataLines.add(key);
        } else {
          if (seenCellIds.has(entry.cell.id)) continue;
          seenCellIds.add(entry.cell.id);
        }
        uniqueEntries.push(entry);
      }
      const rawText = uniqueEntries.map((entry) => entry.line).join("\n");
      if (rawText.length > 0) {
        const budgeted = truncateToBudget(rawText, config.rowMaxChars);
        drafts.push({
          ...base,
          chunkType: "table_row",
          text: budgeted.text,
          cellIds: rowCells.filter((cell) => cell.text.trim().length > 0).map((cell) => cell.id),
          rowIndex,
          headerPath: uniqueNonEmpty(rowHeaderColumnCells.map((cell) => colLabel(cell))),
          metadata: {
            projection: "table_row",
            tableId: table.id,
            rowIndex,
            ...(budgeted.truncated ? { truncated: true } : {}),
          },
        });
        if (budgeted.truncated) {
          let offset = 0;
          for (const entry of uniqueEntries) {
            const lineEnd = offset + entry.line.length;
            offset = lineEnd + 1;
            if (entry.cell === null || lineEnd <= config.rowMaxChars) continue;
            if (emittedCells >= config.maxCellsPerTable) break;
            const cell = entry.cell;
            const columnLabel = colLabel(cell);
            const rawPieces = dedupePreservingRaw([
              documentTitle,
              caption,
              heading,
              rowLabel,
              columnLabel,
              cell.text,
            ]);
            const text = rawPieces.join(" | ");
            if (text.length === 0) continue;
            const cellBudgeted = truncateToBudget(text, config.cellMaxChars);
            drafts.push({
              ...base,
              chunkType: "table_cell",
              text: cellBudgeted.text,
              cellIds: [cell.id],
              rowIndex: cell.rowIndex,
              headerPath: uniqueNonEmpty([...cell.rowHeaderPath, ...cell.colHeaderPath]),
              metadata: {
                projection: "table_cell",
                tableId: table.id,
                rowIndex: cell.rowIndex,
                colIndex: cell.colIndex,
                ...(cellBudgeted.truncated ? { truncated: true } : {}),
              },
            });
            emittedCells += 1;
          }
        }
      }
    }
  }

  return drafts;
}
