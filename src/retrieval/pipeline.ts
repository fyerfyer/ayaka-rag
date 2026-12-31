import { isAbortSignalLike } from "../abort-signal.js";
import {
  EMBEDDING_DEFAULTS,
  PROJECTION_CONFIG,
  PROJECTION_VERSION,
  RETRIEVAL_POLICY,
} from "../config/index.js";
import {
  EmbeddingError,
  IndexNotReadyError,
  InvalidArgumentError,
  RerankError,
  StorageError,
} from "../errors.js";
import type { LexicalIndex } from "../indexing/lexical.js";
import type { VectorFilters, VectorQuery, VectorStore } from "../indexing/vectorstores/types.js";
import { clipText, sanitizeErrorMessage, writeDefaultLog } from "../logging.js";
import { validateUserMetadata } from "../metadata.js";
import {
  type Chunk,
  type ChunkType,
  type Citation,
  type CitationLocator,
  type CitationSource,
  CONTRACT_VERSION,
  type Document,
  type EvidenceItem,
  type EvidenceRelation,
  type EvidenceScores,
  type IndexManifest,
  type MediaReference,
  type RetrievedChunk,
  type SearchFilters,
  type SearchOptions,
  type SearchResult,
  type SearchTraceEvent,
  type SearchTraceStage,
  sha256Hex,
} from "../models.js";
import { analyzeQuery } from "../query/rules.js";
import type { LanguageResource } from "../resources.js";
import type { EvidenceStore } from "../storage/evidence-store.js";
import { assertIndexCompatible } from "../storage/index-compat.js";
import { compactStructuredIdentifier } from "../text/identifiers.js";
import { prepareLexicalQuery } from "../text/lexical-tokens.js";
import { normalizeEmbeddingText } from "../text/normalize.js";
import { buildContext } from "./context.js";
import { matchesChunkFilters } from "./filters.js";
import { type FusedHit, type RankedItem, reciprocalRankFusion } from "./fusion.js";
import type { RerankClient } from "./rerank.js";
import { buildRerankCandidateText } from "./rerank-context.js";

interface RetrievalEmbedder {
  embedQuery(text: string, options?: { signal?: AbortSignal }): Promise<number[]>;
}

export interface RetrievalPipelineOptions {
  store: EvidenceStore;
  lexical: LexicalIndex;
  vectorStore: VectorStore;
  embedder: RetrievalEmbedder;
  embeddingModel: string;
  embeddingNormalize: boolean;
  embeddingMaxInputChars?: number;
  embeddingQueryPrefix?: string;
  embeddingDocumentPrefix?: string;
  chunkingHash: string;
  defaultTopK: number;
  defaultMaxContextChars: number;
  rerankClient?: RerankClient | null;
  rerankEnabled?: boolean;
  identifierCues?: LanguageResource["identifierCues"];
  languageResource?: LanguageResource;
}

interface ValidatedSearchOptions {
  topK: number;
  maxContextChars: number;
  filters: SearchFilters | undefined;
  rerank: boolean | undefined;
  onTrace: ((event: SearchTraceEvent) => void) | undefined;
  signal: AbortSignal | undefined;
}

interface RerankResolution {
  enabled: boolean;
  skipCode: "not_configured" | "disabled" | "no_candidates";
}

const KNOWN_FILTER_KEYS = new Set([
  "documentIds",
  "pages",
  "chunkTypes",
  "excludeChunkTypes",
  "metadata",
]);
const KNOWN_CHUNK_TYPES: ReadonlySet<string> = new Set<ChunkType>([
  "text",
  "table_row",
  "table_cell",
  "table_schema",
  "image",
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function validateStringArray(raw: unknown, label: string): string[] | undefined {
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw) || raw.some((item) => typeof item !== "string")) {
    throw new InvalidArgumentError(`filters.${label} must be an array of strings`);
  }
  return [...(raw as string[])];
}

function validateChunkTypeArray(raw: unknown, label: string): ChunkType[] | undefined {
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw)) {
    throw new InvalidArgumentError(
      `filters.${label} must be an array of known chunk types (text, table_row, table_cell, table_schema, image)`,
    );
  }
  const values: ChunkType[] = [];
  for (const item of raw) {
    if (typeof item !== "string" || !KNOWN_CHUNK_TYPES.has(item)) {
      throw new InvalidArgumentError(
        `filters.${label} must contain only known chunk types (text, table_row, table_cell, table_schema, image)`,
      );
    }
    values.push(item as ChunkType);
  }
  return values;
}

function validateFilters(value: unknown): SearchFilters | undefined {
  if (value === undefined) return undefined;
  if (!isRecord(value)) {
    throw new InvalidArgumentError("filters must be an object");
  }
  for (const key of Object.keys(value)) {
    if (!KNOWN_FILTER_KEYS.has(key)) {
      throw new InvalidArgumentError(`Unknown search filter field: ${key}`);
    }
  }
  const filters: SearchFilters = {};
  const documentIds = validateStringArray(value.documentIds, "documentIds");
  if (documentIds !== undefined) filters.documentIds = documentIds;
  const chunkTypes = validateChunkTypeArray(value.chunkTypes, "chunkTypes");
  if (chunkTypes !== undefined) filters.chunkTypes = chunkTypes;
  const excludeChunkTypes = validateChunkTypeArray(value.excludeChunkTypes, "excludeChunkTypes");
  if (excludeChunkTypes !== undefined) filters.excludeChunkTypes = excludeChunkTypes;

  const rawPages = value.pages;
  if (rawPages !== undefined) {
    if (
      !Array.isArray(rawPages) ||
      rawPages.some((page) => typeof page !== "number" || !Number.isInteger(page) || page < 1)
    ) {
      throw new InvalidArgumentError("filters.pages must be an array of positive integers");
    }
    filters.pages = [...(rawPages as number[])];
  }
  if (value.metadata !== undefined) {
    filters.metadata = validateUserMetadata(value.metadata, {
      allowEmpty: false,
      label: "filters.metadata",
    });
  }
  return filters;
}

function toVectorFilters(
  filters: SearchFilters,
  effectiveDocumentIds: string[] | undefined,
): VectorFilters {
  const vectorFilters: VectorFilters = {};
  if (effectiveDocumentIds !== undefined) vectorFilters.documentIds = [...effectiveDocumentIds];
  if (filters.pages !== undefined) vectorFilters.pages = [...filters.pages];
  if (filters.chunkTypes !== undefined) vectorFilters.chunkTypes = [...filters.chunkTypes];
  if (filters.excludeChunkTypes !== undefined) {
    vectorFilters.excludeChunkTypes = [...filters.excludeChunkTypes];
  }
  return vectorFilters;
}

function validateSearchOptions(
  rawOptions: unknown,
  defaultTopK: number,
  defaultMaxContextChars: number,
): ValidatedSearchOptions {
  if (rawOptions !== undefined && !isRecord(rawOptions)) {
    throw new InvalidArgumentError("search options must be an object");
  }
  const options = rawOptions as SearchOptions | undefined;
  const topK = options?.topK ?? defaultTopK;
  if (!Number.isInteger(topK) || topK < 1 || topK > 100) {
    throw new InvalidArgumentError("topK must be an integer between 1 and 100");
  }
  const maxContextChars = options?.maxContextChars ?? defaultMaxContextChars;
  if (!Number.isInteger(maxContextChars) || maxContextChars < 1) {
    throw new InvalidArgumentError("maxContextChars must be a positive integer");
  }
  if (options?.rerank !== undefined && typeof options.rerank !== "boolean") {
    throw new InvalidArgumentError("rerank must be a boolean");
  }
  if (options?.onTrace !== undefined && typeof options.onTrace !== "function") {
    throw new InvalidArgumentError("onTrace must be a function");
  }
  if (options?.signal !== undefined && !isAbortSignalLike(options.signal)) {
    throw new InvalidArgumentError("signal must be an AbortSignal");
  }
  const filters = validateFilters(options?.filters);
  return {
    topK,
    maxContextChars,
    filters,
    rerank: options?.rerank,
    onTrace: options?.onTrace,
    signal: options?.signal,
  };
}

function validateEmbeddingVector(vectorValue: unknown, expectedDimension: number): number[] {
  if (!Array.isArray(vectorValue)) {
    throw new EmbeddingError("Embedder returned a non-array embedding vector", {
      code: "invalid_response",
    });
  }
  const vector: number[] = [];
  for (const value of vectorValue) {
    if (typeof value !== "number" || !Number.isFinite(value)) {
      throw new EmbeddingError("Embedder returned a non-finite or non-numeric embedding value", {
        code: "invalid_response",
      });
    }
    vector.push(value);
  }
  if (vector.length !== expectedDimension) {
    throw new IndexNotReadyError(
      `Query embedding dimension ${vector.length} does not match index dimension ${expectedDimension}`,
      { code: "embedding_dimension_mismatch" },
    );
  }
  return vector;
}

function pageRange(pageStart: number, pageEnd: number): number[] {
  if (pageEnd < pageStart) return [];
  const pages: number[] = [];
  for (let page = pageStart; page <= pageEnd; page += 1) {
    pages.push(page);
  }
  return pages;
}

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

function raceWithAbort<T>(
  promise: Promise<T>,
  signal: AbortSignal | undefined,
  createError: () => Error,
): Promise<T> {
  if (signal === undefined) return promise;
  if (signal.aborted) return Promise.reject(createError());
  return new Promise<T>((resolve, reject) => {
    function cleanup(): void {
      signal?.removeEventListener("abort", onAbort);
    }
    function onAbort(): void {
      cleanup();
      reject(createError());
    }
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        cleanup();
        resolve(value);
      },
      (error: unknown) => {
        cleanup();
        reject(error);
      },
    );
  });
}

function errorCode(error: unknown): string {
  if (
    error instanceof Error &&
    "code" in error &&
    typeof (error as { code?: unknown }).code === "string"
  ) {
    return (error as { code: string }).code;
  }
  return "error";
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

function relationFromChunk(chunk: RetrievedChunk): EvidenceRelation | undefined {
  const metadata = chunk.metadata;
  if (metadata.expansion !== "neighbor") return undefined;
  const kind = metadata.neighborKind;
  if (kind !== "neighbor_chunk" && kind !== "neighbor_table_row") return undefined;
  const anchorChunkId = metadata.anchorChunkId;
  const anchorRank = metadata.anchorRank;
  if (typeof anchorChunkId !== "string" || typeof anchorRank !== "number") return undefined;
  return { kind, anchorChunkId, anchorRank };
}

function toEvidenceItem(
  chunk: RetrievedChunk,
  document: Document,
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

export class RetrievalPipeline {
  private readonly options: RetrievalPipelineOptions;
  private verifiedIndexVersion: string | null = null;

  constructor(options: RetrievalPipelineOptions) {
    this.options = options;
  }

  async search(query: string, options?: SearchOptions): Promise<SearchResult> {
    if (typeof query !== "string") {
      throw new InvalidArgumentError("query must be a string");
    }
    const trimmed = query.trim();
    if (trimmed.length === 0) {
      throw new InvalidArgumentError("query must not be empty");
    }
    const { topK, maxContextChars, filters, rerank, onTrace, signal } = validateSearchOptions(
      options,
      this.options.defaultTopK,
      this.options.defaultMaxContextChars,
    );
    const rerankResolution = this.resolveRerank(rerank);

    const startTrace = (): number => (onTrace === undefined ? 0 : performance.now());
    const reportTraceCallbackError = (error: unknown): void => {
      writeDefaultLog({
        level: "warn",
        scope: "retrieval",
        message: clipText(`Search onTrace callback failed: ${sanitizeErrorMessage(error)}`, 450),
      });
    };
    const emitTrace = (
      stage: SearchTraceStage,
      status: SearchTraceEvent["status"],
      startedAt: number,
      extra: { code?: string; retries?: number; candidates?: number } = {},
    ): void => {
      if (onTrace === undefined) return;
      const event: SearchTraceEvent = {
        stage,
        durationMs: Math.max(0, performance.now() - startedAt),
        status,
      };
      if (extra.code !== undefined) event.code = extra.code;
      if (extra.retries !== undefined) event.retries = extra.retries;
      if (extra.candidates !== undefined) event.candidates = extra.candidates;
      try {
        const result = (onTrace as (event: SearchTraceEvent) => unknown)(event);
        if (
          result !== null &&
          result !== undefined &&
          typeof (result as { then?: unknown }).then === "function"
        ) {
          void Promise.resolve(result).catch(reportTraceCallbackError);
        }
      } catch (error) {
        reportTraceCallbackError(error);
      }
    };

    const indexStart = startTrace();
    let manifest: IndexManifest;
    try {
      manifest = await this.validateIndexReady();
    } catch (error) {
      emitTrace("index_check", "error", indexStart, { code: errorCode(error) });
      throw error;
    }
    emitTrace("index_check", "ok", indexStart);

    const emptyFiltersResult = (): SearchResult => {
      emitTrace("embed", "skipped", startTrace(), { code: "empty_filters" });
      emitTrace("lexical", "skipped", startTrace(), { code: "empty_filters" });
      emitTrace("dense", "skipped", startTrace(), { code: "empty_filters" });
      emitTrace("fusion", "skipped", startTrace(), { code: "empty_filters" });
      emitTrace("rerank", "skipped", startTrace(), { code: rerankResolution.skipCode });
      emitTrace("context", "skipped", startTrace(), { code: "empty_filters" });
      return {
        contractVersion: CONTRACT_VERSION,
        query: trimmed,
        indexVersion: manifest.indexVersion,
        hits: [],
        context: [],
      };
    };

    let metadataDocumentIds: ReadonlySet<string> | undefined;
    let effectiveDocumentIds: string[] | undefined = filters?.documentIds;
    if (filters?.metadata !== undefined) {
      const matchedIds = this.options.store.getDocumentIdsByMetadata(filters.metadata);
      if (matchedIds.length === 0) return emptyFiltersResult();
      const matchedSet = new Set(matchedIds);
      metadataDocumentIds = matchedSet;
      effectiveDocumentIds =
        filters.documentIds === undefined
          ? matchedIds
          : filters.documentIds.filter((documentId) => matchedSet.has(documentId));
      if (effectiveDocumentIds.length === 0) return emptyFiltersResult();
    }
    if (filters !== undefined && !this.options.store.hasChunksMatchingFilters(filters)) {
      return emptyFiltersResult();
    }

    const identifierCues =
      this.options.identifierCues ?? this.options.languageResource?.identifierCues;
    const plan = analyzeQuery(
      trimmed,
      identifierCues === undefined ? undefined : { cues: identifierCues },
    );
    const rerankClient = this.options.rerankClient ?? null;
    const channelTopK =
      rerankResolution.enabled && rerankClient !== null
        ? Math.max(RETRIEVAL_POLICY.channelTopKFloor, topK, rerankClient.maxCandidates)
        : Math.max(RETRIEVAL_POLICY.channelTopKFloor, topK);
    // Start the embedding network request before doing independent local lexical work.
    const embedStart = startTrace();
    const embeddingQueryText = normalizeEmbeddingText(trimmed);
    const embeddingPromise =
      signal === undefined
        ? this.options.embedder.embedQuery(embeddingQueryText)
        : this.options.embedder.embedQuery(embeddingQueryText, { signal });
    // Local synchronous work below may throw before awaiting; mark the promise as handled so a
    // later rejection cannot surface as an unhandled rejection.
    embeddingPromise.catch(() => {});
    const lexicalStart = startTrace();
    let lexicalHits: RankedItem[];
    let exactHits: RankedItem[];
    try {
      lexicalHits = this.options.lexical.search(
        trimmed,
        channelTopK,
        filters === undefined ? undefined : { filters },
      );
      exactHits =
        plan.useExactChannel && plan.exactTerms.length > 0
          ? this.searchExact(plan.exactTerms, filters)
          : [];
      emitTrace("lexical", "ok", lexicalStart, { candidates: lexicalHits.length });
    } catch (error) {
      emitTrace("lexical", "error", lexicalStart, { code: errorCode(error) });
      throw error;
    }

    let queryVector: number[];
    try {
      const embeddingVector = await raceWithAbort(embeddingPromise, signal, () => {
        return new EmbeddingError("embedding request aborted", {
          code: "aborted",
          retryable: false,
          cause: signal?.reason,
        });
      });
      queryVector = validateEmbeddingVector(embeddingVector, manifest.embedding.dimension);
    } catch (error) {
      emitTrace("embed", "error", embedStart, { code: errorCode(error) });
      throw error;
    }
    emitTrace("embed", "ok", embedStart);

    const denseQuery: VectorQuery = { vector: queryVector, topK: channelTopK };
    if (filters !== undefined) {
      denseQuery.filters = toVectorFilters(filters, effectiveDocumentIds);
    }
    const denseStart = startTrace();
    let denseHits: RankedItem[];
    try {
      const rawDenseHits = await this.options.vectorStore.search(denseQuery);
      const denseChunks = new Map(
        this.options.store
          .getChunksByIds(rawDenseHits.map((hit) => hit.chunkId))
          .map((chunk) => [chunk.id, chunk]),
      );
      denseHits = [];
      for (const hit of rawDenseHits) {
        const chunk = denseChunks.get(hit.chunkId);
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
      emitTrace("dense", "ok", denseStart, { candidates: denseHits.length });
    } catch (error) {
      emitTrace("dense", "error", denseStart, { code: errorCode(error) });
      throw error;
    }

    const fusionStart = startTrace();
    const documentCache = new Map<string, Document>();
    let candidates: RetrievedChunk[];
    try {
      const lists: Record<string, RankedItem[]> = {};
      if (denseHits.length > 0) lists.dense = denseHits;
      if (lexicalHits.length > 0) lists.lexical = lexicalHits;
      if (exactHits.length > 0) lists.exact_lexical = exactHits;
      const fused = reciprocalRankFusion(lists, {
        k: RETRIEVAL_POLICY.rrfK,
        weights: RETRIEVAL_POLICY.rrfWeights,
      });
      const candidateDepth =
        rerankResolution.enabled && rerankClient !== null
          ? Math.max(RETRIEVAL_POLICY.candidateDepthFloor, topK, rerankClient.maxCandidates)
          : Math.max(RETRIEVAL_POLICY.candidateDepthFloor, topK);
      candidates = this.materialize(fused.slice(0, candidateDepth), documentCache);
      emitTrace("fusion", "ok", fusionStart, { candidates: fused.length });
    } catch (error) {
      emitTrace("fusion", "error", fusionStart, { code: errorCode(error) });
      throw error;
    }

    let orderedCandidates = candidates;
    if (rerankResolution.enabled && rerankClient !== null) {
      if (candidates.length === 0) {
        emitTrace("rerank", "skipped", startTrace(), { code: "no_candidates" });
      } else {
        const rerankStart = startTrace();
        const pool = candidates.slice(0, rerankClient.maxCandidates);
        const queryTokens = prepareLexicalQuery(trimmed, {
          stopwords: this.options.languageResource?.stopwords,
        });
        const texts = pool.map((candidate) => {
          const document = documentCache.get(candidate.documentId);
          if (document === undefined) {
            throw new IndexNotReadyError(
              `Chunk ${candidate.chunkId} references missing document ${candidate.documentId}; rebuild the index`,
              { code: "index_stale" },
            );
          }
          return buildRerankCandidateText({
            documentTitle: document.title,
            documentFilename: document.filename,
            sectionPath: candidate.sectionPath,
            content: candidate.text,
            maxTextChars: rerankClient.maxTextChars,
            queryHasExactIdentifiers: plan.useExactChannel,
            queryTokens,
            dedupeMetadataWithContent: candidate.chunkType === "table_row",
          }).text;
        });
        try {
          const rerankPromise = rerankClient.rerank(
            embeddingQueryText,
            texts,
            signal === undefined ? undefined : { signal },
          );
          rerankPromise.catch(() => {});
          const result = await raceWithAbort(rerankPromise, signal, () => {
            return new RerankError("rerank request aborted", {
              code: "aborted",
              retryable: false,
              attempts: 1,
              cause: signal?.reason,
            });
          });
          const seen = new Set<number>();
          const reorderedPool: RetrievedChunk[] = [];
          for (const hit of result.hits) {
            if (
              !Number.isInteger(hit.index) ||
              hit.index < 0 ||
              hit.index >= pool.length ||
              seen.has(hit.index)
            ) {
              throw new RerankError("Rerank client returned an invalid candidate index", {
                code: "invalid_response",
                retryable: false,
                attempts: result.attempts,
              });
            }
            seen.add(hit.index);
            const candidate = pool[hit.index];
            if (candidate === undefined) continue;
            candidate.scores.rerank = hit.score;
            reorderedPool.push(candidate);
          }
          if (reorderedPool.length !== pool.length) {
            throw new RerankError("Rerank client did not return every candidate", {
              code: "invalid_response",
              retryable: false,
              attempts: result.attempts,
            });
          }
          orderedCandidates = [...reorderedPool, ...candidates.slice(pool.length)];
          emitTrace("rerank", "ok", rerankStart, {
            candidates: pool.length,
            retries: Math.max(0, result.attempts - 1),
          });
        } catch (error) {
          const rerankError =
            error instanceof RerankError
              ? error
              : new RerankError(clipText(`Rerank failed: ${sanitizeErrorMessage(error)}`, 450), {
                  code: "network_error",
                  retryable: false,
                  attempts: 1,
                  cause: error,
                });
          emitTrace("rerank", "error", rerankStart, {
            code: rerankError.code,
            retries: Math.max(0, (rerankError.attempts ?? 1) - 1),
          });
          throw rerankError;
        }
      }
    } else {
      emitTrace("rerank", "skipped", startTrace(), { code: rerankResolution.skipCode });
    }

    const contextStart = startTrace();
    try {
      const ranked = orderedCandidates.map((candidate, index) => ({
        ...candidate,
        rank: index + 1,
      }));
      const hitsRetrieved = ranked.slice(0, topK);
      const baseContext = buildContext(hitsRetrieved, {
        maxChunks: RETRIEVAL_POLICY.contextMaxChunks,
        maxChars: maxContextChars,
      }).context;
      const neighbors = this.collectNeighbors(
        baseContext,
        filters,
        new Set(hitsRetrieved.map((hit) => hit.chunkId)),
        metadataDocumentIds,
      );
      const contextRetrieved = buildContext([...hitsRetrieved, ...neighbors], {
        maxChunks: RETRIEVAL_POLICY.contextMaxChunks,
        maxChars: maxContextChars,
      }).context;

      const getDocument = (documentId: string): Document => {
        const cached = documentCache.get(documentId);
        if (cached !== undefined) return cached;
        const document = this.options.store.getDocument(documentId);
        if (document === null) {
          throw new IndexNotReadyError(
            `Document ${documentId} is missing from the canonical store; rebuild the index`,
            { code: "index_stale" },
          );
        }
        documentCache.set(documentId, document);
        return document;
      };
      const hits = hitsRetrieved.map((chunk) =>
        toEvidenceItem(chunk, getDocument(chunk.documentId)),
      );
      const context = contextRetrieved.map((chunk) =>
        toEvidenceItem(chunk, getDocument(chunk.documentId), relationFromChunk(chunk)),
      );
      emitTrace("context", "ok", contextStart, { candidates: context.length });
      return {
        contractVersion: CONTRACT_VERSION,
        query: trimmed,
        indexVersion: manifest.indexVersion,
        hits,
        context,
      };
    } catch (error) {
      emitTrace("context", "error", contextStart, { code: errorCode(error) });
      throw error;
    }
  }

  private resolveRerank(requested: boolean | undefined): RerankResolution {
    const client = this.options.rerankClient ?? null;
    const globallyEnabled = client !== null && (this.options.rerankEnabled ?? true);
    if (requested === true) {
      if (client === null) {
        throw new InvalidArgumentError(
          "Rerank was requested but no rerank endpoint is configured",
          { code: "rerank_not_configured" },
        );
      }
      if (!globallyEnabled) {
        throw new InvalidArgumentError(
          "Rerank was requested but reranking is disabled by configuration",
          { code: "rerank_disabled" },
        );
      }
      return { enabled: true, skipCode: "no_candidates" };
    }
    if (requested === false) {
      return {
        enabled: false,
        skipCode: client === null ? "not_configured" : "disabled",
      };
    }
    if (client === null) return { enabled: false, skipCode: "not_configured" };
    if (!globallyEnabled) return { enabled: false, skipCode: "disabled" };
    return { enabled: true, skipCode: "no_candidates" };
  }

  private collectNeighbors(
    anchors: RetrievedChunk[],
    filters: SearchFilters | undefined,
    excludedIds: ReadonlySet<string>,
    metadataDocumentIds?: ReadonlySet<string>,
  ): RetrievedChunk[] {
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
          adjacent = this.options.store.getTableRowChunks(
            tableId,
            rowIndex,
            RETRIEVAL_POLICY.neighborWindow,
          );
          kind = "neighbor_table_row";
        } else {
          adjacent = [];
          kind = "neighbor_chunk";
        }
      } else {
        adjacent = this.options.store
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

  private async validateIndexReady(): Promise<IndexManifest> {
    const { store, lexical, vectorStore } = this.options;
    const manifest = store.getManifest();
    if (manifest === null) {
      this.verifiedIndexVersion = null;
      throw new IndexNotReadyError("Index manifest is missing; ingest documents before searching", {
        code: "index_missing",
      });
    }
    if (this.verifiedIndexVersion === manifest.indexVersion) {
      return manifest;
    }
    this.verifiedIndexVersion = null;
    const counts = store.counts();
    if (counts.chunks === 0) {
      throw new IndexNotReadyError("Index contains no chunks; ingest documents before searching", {
        code: "index_missing",
      });
    }
    if (store.corpusHash() !== manifest.corpusHash) {
      throw new IndexNotReadyError(
        "Index corpus hash is stale; re-ingest documents to rebuild the index",
        { code: "index_stale" },
      );
    }
    if (store.chunkHash() !== manifest.chunkHash) {
      throw new IndexNotReadyError(
        "Index chunk hash is stale; re-ingest documents to rebuild the index",
        { code: "index_stale" },
      );
    }
    if (store.denseTextHash() !== manifest.denseTextHash) {
      throw new IndexNotReadyError(
        "Index dense text hash is stale; re-ingest documents to rebuild the index",
        { code: "index_stale" },
      );
    }
    assertIndexCompatible(manifest, {
      embeddingModel: this.options.embeddingModel,
      embeddingNormalize: this.options.embeddingNormalize,
      embeddingMaxInputChars:
        this.options.embeddingMaxInputChars ?? EMBEDDING_DEFAULTS.maxInputChars,
      embeddingQueryPrefix: this.options.embeddingQueryPrefix ?? EMBEDDING_DEFAULTS.queryPrefix,
      embeddingDocumentPrefix:
        this.options.embeddingDocumentPrefix ?? EMBEDDING_DEFAULTS.documentPrefix,
      requirePositiveDimension: true,
      chunkingHash: this.options.chunkingHash,
      projectionVersion: PROJECTION_VERSION,
      projections: PROJECTION_CONFIG,
      vectorStore,
    });
    const projectionIssue = lexical.projectionIssue();
    if (projectionIssue !== null) {
      throw new IndexNotReadyError(`Lexical projection is not ready: ${projectionIssue}`, {
        code: "projection_missing",
      });
    }
    if (
      manifest.counts.documents !== counts.documents ||
      manifest.counts.chunks !== counts.chunks
    ) {
      throw new IndexNotReadyError(
        "Index manifest counts do not match stored canonical counts; rebuild the index",
        { code: "index_stale" },
      );
    }
    const vectorCount = await vectorStore.count();
    if (vectorCount !== counts.chunks) {
      throw new IndexNotReadyError(
        `Vector store count ${vectorCount} does not match chunk count ${counts.chunks}`,
        { code: "vector_count_mismatch" },
      );
    }
    this.verifiedIndexVersion = manifest.indexVersion;
    return manifest;
  }

  private searchExact(terms: string[], filters: SearchFilters | undefined): RankedItem[] {
    const byChunkId = new Map<string, RankedItem>();
    const searchTerms = new Set<string>();
    for (const term of terms) {
      searchTerms.add(term);
      const compact = compactStructuredIdentifier(term);
      if (compact !== null && compact !== term) searchTerms.add(compact);
    }
    for (const term of searchTerms) {
      const hits = this.options.lexical.searchPhrase(
        term,
        20,
        filters === undefined ? undefined : { filters },
      );
      for (const hit of hits) {
        const existing = byChunkId.get(hit.chunkId);
        if (existing === undefined) {
          byChunkId.set(hit.chunkId, { chunkId: hit.chunkId, score: hit.score });
        } else if (hit.score > existing.score) {
          existing.score = hit.score;
        }
      }
    }
    return [...byChunkId.values()].sort((left, right) => {
      if (right.score !== left.score) return right.score - left.score;
      if (left.chunkId < right.chunkId) return -1;
      if (left.chunkId > right.chunkId) return 1;
      return 0;
    });
  }

  private materialize(
    fusedHits: FusedHit[],
    documentCache: Map<string, Document>,
  ): RetrievedChunk[] {
    if (fusedHits.length === 0) return [];
    const { store } = this.options;
    const chunks = store.getChunksByIds(fusedHits.map((hit) => hit.chunkId));
    const chunkById = new Map(chunks.map((chunk) => [chunk.id, chunk]));
    const retrieved: RetrievedChunk[] = [];
    for (const fusedHit of fusedHits) {
      const chunk = chunkById.get(fusedHit.chunkId);
      if (chunk === undefined) {
        throw new IndexNotReadyError(
          `Fused chunk ${fusedHit.chunkId} is missing from the canonical store; rebuild the index`,
          { code: "index_stale" },
        );
      }
      if (!documentCache.has(chunk.documentId)) {
        const document = store.getDocument(chunk.documentId);
        if (document === null) {
          throw new IndexNotReadyError(
            `Chunk ${chunk.id} references missing document ${chunk.documentId}; rebuild the index`,
            { code: "index_stale" },
          );
        }
        documentCache.set(chunk.documentId, document);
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
}
