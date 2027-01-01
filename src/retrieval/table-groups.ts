import type { RetrievedChunk } from "../domain/chunks.js";
import type { EvidenceStore } from "../storage/evidence/index.js";
import { normalizeSearchText } from "../text/normalize.js";

export function buildTableRowGroupKey(
  store: EvidenceStore,
  candidates: readonly RetrievedChunk[],
): (candidate: RetrievedChunk) => string | null {
  const tableIds = new Set<string>();
  for (const candidate of candidates) {
    if (candidate.chunkType !== "table_row") continue;
    const tableId = candidate.tableId;
    if (typeof tableId === "string" && tableId.length > 0) tableIds.add(tableId);
  }
  const tableMetaById = new Map<string, { caption: string; headers: string; shape: string }>();
  if (tableIds.size > 0) {
    const tableIdList = [...tableIds];
    const tableById = new Map(store.getTablesByIds(tableIdList).map((table) => [table.id, table]));
    const headerCellsByTable = new Map<string, string[]>();
    for (const cell of store.getTableHeaderCells(tableIdList)) {
      const text = normalizeSearchText(cell.text);
      if (text.length === 0) continue;
      const list = headerCellsByTable.get(cell.tableId);
      if (list === undefined) {
        headerCellsByTable.set(cell.tableId, [text]);
      } else {
        list.push(text);
      }
    }
    for (const tableId of tableIdList) {
      const table = tableById.get(tableId) ?? null;
      const headers = [...new Set(headerCellsByTable.get(tableId) ?? [])].sort().join("|");
      tableMetaById.set(tableId, {
        caption: normalizeSearchText(table?.caption ?? ""),
        headers,
        shape: table === null ? "" : `${table.headerRows}:${table.headerCols}:${table.nCols}`,
      });
    }
  }
  const tableGroupKeys = new Map<string, string>();
  return (candidate: RetrievedChunk): string | null => {
    if (candidate.chunkType !== "table_row") return null;
    const tableId = candidate.tableId;
    if (typeof tableId !== "string" || tableId.length === 0) return null;
    const cached = tableGroupKeys.get(tableId);
    if (cached !== undefined) return cached;
    const meta = tableMetaById.get(tableId);
    const caption = meta?.caption ?? "";
    const section = normalizeSearchText(candidate.sectionPath.at(-1) ?? "");
    const headers = meta?.headers ?? "";
    const shape = meta?.shape ?? "";
    const key =
      caption && headers
        ? `caption:${caption}|section:${section}|shape:${shape}|headers:${headers}`
        : `table:${tableId}`;
    tableGroupKeys.set(tableId, key);
    return key;
  };
}
