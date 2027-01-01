import type {
  Citation,
  CitationLocator,
  CitationSource,
  EvidenceItem,
  EvidenceRelation,
  EvidenceScores,
  MediaReference,
} from "../contracts/retrieval.js";
import type { Chunk, RetrievedChunk } from "../domain/chunks.js";
import type { StoredDocument } from "../domain/documents.js";
import { IndexNotReadyError, StorageError } from "../errors.js";
import type { EvidenceStore } from "../storage/evidence/index.js";
import type { FusedHit } from "./fusion.js";
import { isRecord } from "./search-validation.js";

export function pageRange(pageStart: number, pageEnd: number): number[] {
  if (pageEnd < pageStart) return [];
  const pages: number[] = [];
  for (let page = pageStart; page <= pageEnd; page += 1) {
    pages.push(page);
  }
  return pages;
}

function mediaFromMetadata(metadata: Record<string, unknown>): MediaReference[] | undefined {
  if (metadata.media === undefined) return undefined;
  const raw = metadata.media;
  if (!Array.isArray(raw) || raw.length === 0) {
    throw new StorageError("Invalid chunk media metadata", { code: "schema_mismatch" });
  }
  const media: MediaReference[] = [];
  for (const entry of raw) {
    if (
      !isRecord(entry) ||
      typeof entry.figureId !== "string" ||
      entry.figureId.length === 0 ||
      typeof entry.blockId !== "string" ||
      entry.blockId.length === 0 ||
      typeof entry.page !== "number" ||
      !Number.isInteger(entry.page) ||
      entry.page < 1 ||
      entry.kind !== "image" ||
      (entry.assetName !== undefined && typeof entry.assetName !== "string") ||
      (entry.mimeType !== undefined && typeof entry.mimeType !== "string")
    ) {
      throw new StorageError("Invalid chunk media metadata", { code: "schema_mismatch" });
    }
    const reference: MediaReference = {
      figureId: entry.figureId,
      blockId: entry.blockId,
      page: entry.page,
      kind: "image",
    };
    if (typeof entry.assetName === "string") reference.assetName = entry.assetName;
    if (typeof entry.mimeType === "string") reference.mimeType = entry.mimeType;
    media.push(reference);
  }
  return media;
}

export function relationFromChunk(chunk: RetrievedChunk): EvidenceRelation | undefined {
  const metadata = chunk.metadata;
  if (metadata.expansion !== "neighbor") return undefined;
  const kind = metadata.neighborKind;
  if (kind !== "neighbor_chunk" && kind !== "neighbor_table_row") return undefined;
  const anchorChunkId = metadata.anchorChunkId;
  const anchorRank = metadata.anchorRank;
  if (typeof anchorChunkId !== "string" || typeof anchorRank !== "number") return undefined;
  return { kind, anchorChunkId, anchorRank };
}

export function toEvidenceItem(
  chunk: RetrievedChunk,
  document: StoredDocument,
  relation?: EvidenceRelation,
): EvidenceItem {
  const source: CitationSource = {
    uri: document.sourcePath,
    filename: document.filename,
    contentHash: document.sourceHash,
    version: document.version,
  };
  if (document.parserVersion) {
    source.parserVersion = document.parserVersion;
  }
  const locator: CitationLocator = {
    pages: [...chunk.pages],
    sectionPath: [...chunk.sectionPath],
    blockIds: [...chunk.blockIds],
  };
  if (typeof chunk.tableId === "string" && chunk.tableId.length > 0) {
    locator.tableId = chunk.tableId;
  }
  if (typeof chunk.rowIndex === "number") {
    locator.rowIndex = chunk.rowIndex;
  }
  if (chunk.cellIds.length > 0) {
    locator.cellIds = [...chunk.cellIds];
  }
  const media = mediaFromMetadata(chunk.metadata);
  const citation: Citation = {
    id: chunk.chunkId,
    documentId: chunk.documentId,
    chunkId: chunk.chunkId,
    title: document.title,
    source,
    locator,
  };
  if (media !== undefined) citation.media = media;
  const scores: EvidenceScores = { channels: { ...chunk.scores.channels } };
  if (relation === undefined) {
    scores.fused = chunk.score;
  }
  if (chunk.scores.rerank !== undefined) {
    scores.rerank = chunk.scores.rerank;
  }
  const item: EvidenceItem = {
    citation,
    content: chunk.text,
    chunkType: chunk.chunkType,
    rank: chunk.rank,
    scores,
  };
  if (relation !== undefined) item.relation = relation;
  if (chunk.metadata.truncated === true || chunk.metadata.truncatedBinding === true) {
    item.truncated = true;
  }
  return item;
}

export function materializeRetrievedChunks(
  store: EvidenceStore,
  fusedHits: FusedHit[],
  documentCache: Map<string, StoredDocument>,
  chunkCache?: Map<string, Chunk>,
): RetrievedChunk[] {
  if (fusedHits.length === 0) return [];
  const chunksById = chunkCache ?? new Map<string, Chunk>();
  const missingChunkIds: string[] = [];
  const seenMissingChunkIds = new Set<string>();
  for (const fusedHit of fusedHits) {
    if (chunksById.has(fusedHit.chunkId)) continue;
    if (seenMissingChunkIds.has(fusedHit.chunkId)) continue;
    seenMissingChunkIds.add(fusedHit.chunkId);
    missingChunkIds.push(fusedHit.chunkId);
  }
  if (missingChunkIds.length > 0) {
    for (const chunk of store.getChunksByIds(missingChunkIds)) {
      chunksById.set(chunk.id, chunk);
    }
  }
  const missingDocumentIds: string[] = [];
  const seenMissingDocumentIds = new Set<string>();
  for (const fusedHit of fusedHits) {
    const chunk = chunksById.get(fusedHit.chunkId);
    if (chunk === undefined) continue;
    if (documentCache.has(chunk.documentId)) continue;
    if (seenMissingDocumentIds.has(chunk.documentId)) continue;
    seenMissingDocumentIds.add(chunk.documentId);
    missingDocumentIds.push(chunk.documentId);
  }
  if (missingDocumentIds.length > 0) {
    for (const document of store.getDocumentsByIds(missingDocumentIds)) {
      documentCache.set(document.id, document);
    }
  }
  const retrieved: RetrievedChunk[] = [];
  for (const fusedHit of fusedHits) {
    const chunk = chunksById.get(fusedHit.chunkId);
    if (chunk === undefined) {
      throw new IndexNotReadyError(
        `Fused chunk ${fusedHit.chunkId} is missing from the canonical store; rebuild the index`,
        { code: "index_stale" },
      );
    }
    if (!documentCache.has(chunk.documentId)) {
      throw new IndexNotReadyError(
        `Chunk ${chunk.id} references missing document ${chunk.documentId}; rebuild the index`,
        { code: "index_stale" },
      );
    }
    retrieved.push({
      rank: retrieved.length + 1,
      chunkId: chunk.id,
      score: fusedHit.score,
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
      scores: { channels: { ...fusedHit.stageScores } },
      metadata: { ...chunk.metadata, chunkIndex: chunk.chunkIndex },
    });
  }
  return retrieved;
}
