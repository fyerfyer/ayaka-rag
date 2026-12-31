import { RETRIEVAL_POLICY } from "../config/index.js";
import type { Chunk, EvidenceRelation, RetrievedChunk, SearchFilters } from "../models.js";
import type { EvidenceStore } from "../storage/evidence-store.js";
import { pageRange } from "./evidence.js";
import { matchesChunkFilters } from "./filters.js";

function sameSectionPath(left: readonly string[], right: readonly string[]): boolean {
  if (left.length !== right.length) return false;
  for (let index = 0; index < left.length; index += 1) {
    if (left[index] !== right[index]) return false;
  }
  return true;
}

function isTableProjectionType(chunkType: string): boolean {
  return chunkType === "table_schema" || chunkType === "table_row" || chunkType === "table_cell";
}

function neighborMatchesAnchor(anchor: RetrievedChunk, neighbor: Chunk): boolean {
  if (!sameSectionPath(anchor.sectionPath, neighbor.sectionPath)) {
    if (anchor.chunkType !== "text" || neighbor.chunkType !== "text") return false;
    const anchorChunkIndex = anchor.metadata.chunkIndex;
    if (typeof anchorChunkIndex !== "number" || !Number.isInteger(anchorChunkIndex)) return false;
    if (neighbor.chunkIndex !== anchorChunkIndex - 1) return false;
    return neighbor.text.trim().length >= RETRIEVAL_POLICY.sectionBoundaryMinChars;
  }
  if (anchor.chunkType === "text") {
    return neighbor.chunkType === "text";
  }
  if (anchor.chunkType === "image") {
    return neighbor.chunkType === "image";
  }
  if (isTableProjectionType(anchor.chunkType)) {
    if (neighbor.chunkType !== anchor.chunkType) return false;
    const anchorTableId = anchor.tableId ?? null;
    if (typeof anchorTableId !== "string" || anchorTableId.length === 0) return false;
    return neighbor.tableId === anchorTableId;
  }
  return neighbor.chunkType === anchor.chunkType;
}

export interface CollectNeighborsInput {
  anchors: RetrievedChunk[];
  store: EvidenceStore;
  filters: SearchFilters | undefined;
  excludedIds: ReadonlySet<string>;
  metadataDocumentIds?: ReadonlySet<string>;
}

export function collectNeighbors(input: CollectNeighborsInput): RetrievedChunk[] {
  const { anchors, store, filters, excludedIds, metadataDocumentIds } = input;
  if (anchors.length === 0) return [];
  const neighbors: RetrievedChunk[] = [];
  const seen = new Set(excludedIds);
  let total = 0;
  for (const anchor of anchors) {
    if (total >= RETRIEVAL_POLICY.neighborTotal) break;
    const chunkIndex = anchor.metadata.chunkIndex;
    const tableId = anchor.tableId ?? null;
    const rowIndex = anchor.rowIndex ?? null;
    let adjacent: Chunk[];
    let kind: EvidenceRelation["kind"];
    if (anchor.chunkType === "table_row") {
      if (typeof tableId === "string" && tableId.length > 0 && typeof rowIndex === "number") {
        adjacent = store.getTableRowChunks(tableId, rowIndex, RETRIEVAL_POLICY.neighborWindow);
        kind = "neighbor_table_row";
      } else {
        adjacent = [];
        kind = "neighbor_chunk";
      }
    } else {
      adjacent = store
        .getAdjacentChunks(anchor.documentId, chunkIndex, RETRIEVAL_POLICY.neighborWindow)
        .filter((chunk) => neighborMatchesAnchor(anchor, chunk));
      kind = "neighbor_chunk";
    }
    let perAnchor = 0;
    for (const chunk of adjacent) {
      if (
        total >= RETRIEVAL_POLICY.neighborTotal ||
        perAnchor >= RETRIEVAL_POLICY.neighborPerAnchor
      )
        break;
      if (seen.has(chunk.id)) continue;
      if (!matchesChunkFilters(chunk, filters, metadataDocumentIds)) continue;
      if (chunk.text.trim().length === 0) continue;
      seen.add(chunk.id);
      neighbors.push({
        rank: anchor.rank,
        chunkId: chunk.id,
        score: 0,
        documentId: chunk.documentId,
        pages: pageRange(chunk.pageStart, chunk.pageEnd),
        blockIds: [...chunk.blockIds],
        text: chunk.text,
        sectionPath: [...chunk.sectionPath],
        chunkType: chunk.chunkType,
        tableId: chunk.tableId,
        tableIds: chunk.tableId === null ? [] : [chunk.tableId],
        rowIndex: chunk.rowIndex,
        cellIds: [...chunk.cellIds],
        headerPath: [...chunk.headerPath],
        unit: chunk.unit,
        scores: { channels: {} },
        metadata: {
          ...chunk.metadata,
          chunkIndex: chunk.chunkIndex,
          expansion: "neighbor",
          neighborKind: kind,
          anchorChunkId: anchor.chunkId,
          anchorRank: anchor.rank,
        },
      });
      perAnchor += 1;
      total += 1;
    }
  }
  return neighbors;
}
