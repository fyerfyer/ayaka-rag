import type { RetrievedChunk } from "../domain/chunks.js";

export interface HitSelectionOptions {
  topK: number;
  maxTableRowsPerTable: number;
  tableRowGroupKey?: (candidate: RetrievedChunk) => string | null;
}

function defaultTableRowKey(candidate: RetrievedChunk): string | null {
  if (candidate.chunkType !== "table_row") return null;
  const tableId = candidate.tableId;
  if (typeof tableId !== "string" || tableId.length === 0) return null;
  return tableId;
}

interface IndexedCandidate {
  candidate: RetrievedChunk;
  index: number;
}

export function selectTopHits(
  candidates: readonly RetrievedChunk[],
  options: HitSelectionOptions,
): RetrievedChunk[] {
  const { topK, maxTableRowsPerTable } = options;
  if (candidates.length === 0 || topK <= 0) return [];
  const rowKey = options.tableRowGroupKey ?? defaultTableRowKey;
  const selected: IndexedCandidate[] = [];
  const overflow: IndexedCandidate[] = [];
  const tableCounts = new Map<string, number>();

  for (let index = 0; index < candidates.length; index += 1) {
    if (selected.length >= topK) break;
    const candidate = candidates[index];
    if (candidate === undefined) continue;
    const isCappedTableRow =
      candidate.chunkType === "table_row" &&
      typeof candidate.tableId === "string" &&
      candidate.tableId.length > 0;
    const key = isCappedTableRow ? rowKey(candidate) : null;
    if (key === null) {
      selected.push({ candidate, index });
      continue;
    }
    const count = tableCounts.get(key) ?? 0;
    if (count >= maxTableRowsPerTable) {
      overflow.push({ candidate, index });
      continue;
    }
    tableCounts.set(key, count + 1);
    selected.push({ candidate, index });
  }

  if (selected.length < topK) {
    for (const entry of overflow) {
      if (selected.length >= topK) break;
      selected.push(entry);
    }
    selected.sort((left, right) => left.index - right.index);
  }
  return selected.map((entry) => entry.candidate);
}
