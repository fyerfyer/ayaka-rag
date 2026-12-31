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

function neighborContentKey(chunk: { chunkType: string; text: string }): string | null {
  if (chunk.chunkType !== "text" && chunk.chunkType !== "image") return null;
  const key = chunk.text
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
  return key.length === 0 ? null : `${chunk.chunkType}:${key}`;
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

interface AnchorNeighborPlan {
  anchor: RetrievedChunk;
  adjacent: Chunk[];
  kind: EvidenceRelation["kind"];
  perAnchorLimit: number;
  smallTableExpansion: boolean;
}

function buildAnchorPlan(anchor: RetrievedChunk, store: EvidenceStore): AnchorNeighborPlan {
  const chunkIndex = anchor.metadata.chunkIndex;
  const tableId = anchor.tableId ?? null;
  const rowIndex = anchor.rowIndex ?? null;
  if (anchor.chunkType === "table_row") {
    if (typeof tableId === "string" && tableId.length > 0 && typeof rowIndex === "number") {
      const table = store.getTable(tableId);
      const dataRowCount =
        table === null ? Number.POSITIVE_INFINITY : Math.max(0, table.nRows - table.headerRows);
      const smallTable = dataRowCount <= RETRIEVAL_POLICY.smallTableMaxRows;
      const window = smallTable
        ? RETRIEVAL_POLICY.smallTableMaxRows
        : RETRIEVAL_POLICY.neighborWindow;
      return {
        anchor,
        adjacent: store.getTableRowChunks(tableId, rowIndex, window),
        kind: "neighbor_table_row",
        perAnchorLimit: smallTable
          ? RETRIEVAL_POLICY.smallTableMaxRows
          : RETRIEVAL_POLICY.neighborPerAnchor,
        smallTableExpansion: smallTable,
      };
    }
    return {
      anchor,
      adjacent: [],
      kind: "neighbor_chunk",
      perAnchorLimit: RETRIEVAL_POLICY.neighborPerAnchor,
      smallTableExpansion: false,
    };
  }
  return {
    anchor,
    adjacent: store
      .getAdjacentChunks(anchor.documentId, chunkIndex, RETRIEVAL_POLICY.neighborWindow)
      .filter((chunk) => neighborMatchesAnchor(anchor, chunk)),
    kind: "neighbor_chunk",
    perAnchorLimit: RETRIEVAL_POLICY.neighborPerAnchor,
    smallTableExpansion: false,
  };
}

export function collectNeighbors(input: CollectNeighborsInput): RetrievedChunk[] {
  const { anchors, store, filters, excludedIds, metadataDocumentIds } = input;
  if (anchors.length === 0) return [];
  const neighbors: RetrievedChunk[] = [];
  const seen = new Set(excludedIds);
  const seenContent = new Set<string>();
  for (const anchor of anchors) {
    const anchorKey = neighborContentKey(anchor);
    if (anchorKey !== null) seenContent.add(anchorKey);
  }
  let total = 0;
  const plans = anchors.map((anchor) => buildAnchorPlan(anchor, store));
  const states = plans.map((plan) => ({ plan, cursor: 0, added: 0 }));

  const addNeighbors = (state: (typeof states)[number], maxAdded: number): void => {
    const { plan } = state;
    while (
      total < RETRIEVAL_POLICY.neighborTotal &&
      state.added < maxAdded &&
      state.cursor < plan.adjacent.length
    ) {
      const chunk = plan.adjacent[state.cursor];
      state.cursor += 1;
      if (chunk === undefined) continue;
      if (seen.has(chunk.id)) continue;
      if (!matchesChunkFilters(chunk, filters, metadataDocumentIds)) continue;
      if (chunk.text.trim().length === 0) continue;
      const contentKey = neighborContentKey(chunk);
      if (contentKey !== null && seenContent.has(contentKey)) continue;
      seen.add(chunk.id);
      if (contentKey !== null) seenContent.add(contentKey);
      const anchor = plan.anchor;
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
          neighborKind: plan.kind,
          anchorChunkId: anchor.chunkId,
          anchorRank: anchor.rank,
        },
      });
      state.added += 1;
      total += 1;
    }
  };

  for (const state of states) {
    if (total >= RETRIEVAL_POLICY.neighborTotal) break;
    addNeighbors(
      state,
      state.plan.smallTableExpansion
        ? state.plan.perAnchorLimit
        : Math.min(1, state.plan.perAnchorLimit),
    );
  }
  for (const state of states) {
    if (total >= RETRIEVAL_POLICY.neighborTotal) break;
    if (!state.plan.smallTableExpansion) addNeighbors(state, state.plan.perAnchorLimit);
  }
  neighbors.sort((left, right) => left.rank - right.rank);
  return neighbors;
}
