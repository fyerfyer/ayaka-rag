import type { Table, TableCell } from "../../contracts/documents.js";
import { mapTableCellRow, mapTableRow, type TableCellRow, type TableRow } from "../rows.js";
import { canonicalJson, type Db } from "../sqlite.js";
import { prepareCached } from "../statement-cache.js";

export function replaceTablesRaw(
  db: Db,
  documentId: string,
  tables: Table[],
  cells: TableCell[],
): void {
  prepareCached(db, "DELETE FROM table_cells WHERE document_id = ?").run(documentId);
  prepareCached(db, "DELETE FROM tables WHERE document_id = ?").run(documentId);
  const insertTable = prepareCached(
    db,
    `INSERT INTO tables (
       id, block_id, document_id, page_index, bbox, caption, footnotes,
       n_rows, n_cols, header_rows, header_cols, html, markdown, unit, scale
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  for (const table of tables) {
    insertTable.run(
      table.id,
      table.blockId,
      documentId,
      table.pageIndex,
      table.bbox === null ? null : canonicalJson(table.bbox),
      table.caption,
      canonicalJson(table.footnotes),
      table.nRows,
      table.nCols,
      table.headerRows,
      table.headerCols,
      table.html,
      table.markdown,
      table.unit,
      table.scale,
    );
  }
  const insertCell = prepareCached(
    db,
    `INSERT INTO table_cells (
       id, table_id, document_id, row_index, col_index, row_span, col_span,
       text, is_header, row_header_path, col_header_path, normalized_text,
       number_value, unit, scale
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  for (const cell of cells) {
    insertCell.run(
      cell.id,
      cell.tableId,
      documentId,
      cell.rowIndex,
      cell.colIndex,
      cell.rowSpan,
      cell.colSpan,
      cell.text,
      cell.isHeader ? 1 : 0,
      canonicalJson(cell.rowHeaderPath),
      canonicalJson(cell.colHeaderPath),
      cell.normalizedText,
      cell.numberValue,
      cell.unit,
      cell.scale,
    );
  }
}

export function getTables(db: Db, documentId?: string): Table[] {
  const rows =
    documentId === undefined
      ? (prepareCached(
          db,
          "SELECT * FROM tables ORDER BY document_id, page_index, id",
        ).all() as TableRow[])
      : (prepareCached(
          db,
          "SELECT * FROM tables WHERE document_id = ? ORDER BY page_index, id",
        ).all(documentId) as TableRow[]);
  return rows.map(mapTableRow);
}

export function getTablesByIds(db: Db, ids: readonly string[]): Table[] {
  if (ids.length === 0) return [];
  const rows = prepareCached(
    db,
    "SELECT * FROM tables WHERE id IN (SELECT value FROM json_each(?))",
  ).all(JSON.stringify([...ids])) as TableRow[];
  const byId = new Map<string, Table>();
  for (const row of rows) {
    const table = mapTableRow(row);
    byId.set(table.id, table);
  }
  const result: Table[] = [];
  for (const id of ids) {
    const table = byId.get(id);
    if (table !== undefined) result.push(table);
  }
  return result;
}

export function getTable(db: Db, tableId: string): Table | null {
  const row = prepareCached(db, "SELECT * FROM tables WHERE id = ?").get(tableId) as
    | TableRow
    | undefined;
  return row ? mapTableRow(row) : null;
}

export function getTableCells(db: Db, tableId: string): TableCell[] {
  const rows = prepareCached(
    db,
    "SELECT * FROM table_cells WHERE table_id = ? ORDER BY row_index, col_index, id",
  ).all(tableId) as TableCellRow[];
  return rows.map(mapTableCellRow);
}

export function getTableHeaderCells(db: Db, tableIds: readonly string[]): TableCell[] {
  if (tableIds.length === 0) return [];
  const uniqueIds = [...new Set(tableIds)];
  const rows = prepareCached(
    db,
    `SELECT * FROM table_cells
     WHERE table_id IN (SELECT value FROM json_each(?))
       AND is_header = 1
     ORDER BY table_id ASC, row_index ASC, col_index ASC, id ASC`,
  ).all(JSON.stringify(uniqueIds)) as TableCellRow[];
  return rows.map(mapTableCellRow);
}

export function getAllTableCells(db: Db): TableCell[] {
  const rows = prepareCached(
    db,
    `SELECT * FROM table_cells
     ORDER BY document_id, table_id, row_index, col_index, id`,
  ).all() as TableCellRow[];
  return rows.map(mapTableCellRow);
}
