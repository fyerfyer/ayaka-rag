import type { VectorHit } from "../adapters.js";
import { RETRIEVAL_POLICY } from "../config/index.js";
import type { EvidenceItem, SearchOptions } from "../contracts/retrieval.js";
import type { Chunk, RetrievedChunk } from "../domain/chunks.js";
import type { StoredDocument } from "../domain/documents.js";
import { sha256Hex } from "../domain/ids.js";
import { IndexNotReadyError } from "../errors.js";
import type { EvidenceStore } from "../storage/evidence/index.js";
import { buildContext } from "./context.js";
import { relationFromChunk, toEvidenceItem } from "./evidence.js";
import type { RankedItem } from "./fusion.js";
import { selectTopHits } from "./hit-selection.js";
import { collectNeighbors } from "./neighbors.js";
import { buildTableRowGroupKey } from "./table-groups.js";

export function canonicalDenseHits(
  store: EvidenceStore,
  rawDenseHits: readonly VectorHit[],
  chunkCache: Map<string, Chunk>,
): RankedItem[] {
  for (const chunk of store.getChunksByIds(rawDenseHits.map((hit) => hit.chunkId))) {
    chunkCache.set(chunk.id, chunk);
  }
  const denseHits: RankedItem[] = [];
  for (const hit of rawDenseHits) {
    const chunk = chunkCache.get(hit.chunkId);
    if (chunk === undefined) {
      throw new IndexNotReadyError(
        `Vector hit ${hit.chunkId} is missing from the canonical store; rebuild the index`,
        { code: "index_stale" },
      );
    }
    if (hit.vectorHash !== sha256Hex(chunk.embeddingText)) {
      // Stale/orphan point from a failed upsert/commit/cleanup; canonical evidence wins.
      continue;
    }
    denseHits.push({ chunkId: hit.chunkId, score: hit.score });
  }
  return denseHits;
}

export interface AssembleHitsAndContextOptions {
  store: EvidenceStore;
  orderedCandidates: RetrievedChunk[];
  documentCache: Map<string, StoredDocument>;
  topK: number;
  maxContextChars: number;
  filters: SearchOptions["filters"];
  metadataDocumentIds: ReadonlySet<string> | undefined;
}

export interface AssembledResults {
  hits: EvidenceItem[];
  context: EvidenceItem[];
}

export function assembleHitsAndContext(options: AssembleHitsAndContextOptions): AssembledResults {
  const { store, orderedCandidates, documentCache, topK, maxContextChars, filters } = options;
  const { metadataDocumentIds } = options;
  const tableRowGroupKey = buildTableRowGroupKey(store, orderedCandidates);
  const ranked = selectTopHits(orderedCandidates, {
    topK,
    maxTableRowsPerTable: RETRIEVAL_POLICY.maxTableRowsPerTableInHits,
    tableRowGroupKey,
  }).map((candidate, index) => ({
    ...candidate,
    rank: index + 1,
  }));
  const hitsRetrieved = ranked;
  const baseContext = buildContext(hitsRetrieved, {
    maxChunks: RETRIEVAL_POLICY.contextMaxChunks,
    maxChars: maxContextChars,
  }).context;
  const neighbors = collectNeighbors({
    anchors: baseContext,
    store,
    filters,
    excludedIds: new Set(hitsRetrieved.map((hit) => hit.chunkId)),
    metadataDocumentIds,
  });
  const contextRetrieved = buildContext([...hitsRetrieved, ...neighbors], {
    maxChunks: RETRIEVAL_POLICY.contextMaxChunks,
    maxChars: maxContextChars,
  }).context;

  const getDocument = (documentId: string): StoredDocument => {
    const cached = documentCache.get(documentId);
    if (cached !== undefined) return cached;
    const document = store.getDocument(documentId);
    if (document === null) {
      throw new IndexNotReadyError(
        `Document ${documentId} is missing from the canonical store; rebuild the index`,
        { code: "index_stale" },
      );
    }
    documentCache.set(documentId, document);
    return document;
  };
  const hits = hitsRetrieved.map((chunk) => toEvidenceItem(chunk, getDocument(chunk.documentId)));
  const context = contextRetrieved.map((chunk) =>
    toEvidenceItem(chunk, getDocument(chunk.documentId), relationFromChunk(chunk)),
  );
  return { hits, context };
}
