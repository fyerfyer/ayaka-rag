import { raceWithAbort } from "../abort-signal.js";
import { RETRIEVAL_POLICY } from "../config/index.js";
import {
  EmbeddingError,
  IndexNotReadyError,
  InvalidArgumentError,
  RerankError,
} from "../errors.js";
import type { LexicalIndex } from "../indexing/lexical.js";
import type { VectorQuery, VectorStore } from "../indexing/vectorstores/types.js";
import { clipText, sanitizeErrorMessage, writeDefaultLog } from "../logging.js";
import {
  CONTRACT_VERSION,
  type Document,
  type IndexManifest,
  type RetrievedChunk,
  type SearchOptions,
  type SearchResult,
  type SearchTraceEvent,
  type SearchTraceStage,
  sha256Hex,
} from "../models.js";
import { analyzeQuery } from "../query/rules.js";
import type { LanguageResource } from "../resources.js";
import type { EvidenceStore } from "../storage/evidence-store.js";
import { compactStructuredIdentifier } from "../text/identifiers.js";
import { prepareLexicalQuery } from "../text/lexical-tokens.js";
import { normalizeEmbeddingText, normalizeSearchText } from "../text/normalize.js";
import { buildContext } from "./context.js";
import { materializeRetrievedChunks, relationFromChunk, toEvidenceItem } from "./evidence.js";
import { type RankedItem, reciprocalRankFusion } from "./fusion.js";
import { selectTopHits } from "./hit-selection.js";
import { IndexReadinessGuard } from "./index-check.js";
import { collectNeighbors } from "./neighbors.js";
import type { RerankClient } from "./rerank.js";
import { rerankCandidates, resolveRerank } from "./rerank-stage.js";
import {
  toVectorFilters,
  validateEmbeddingVector,
  validateSearchOptions,
} from "./search-validation.js";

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

export class RetrievalPipeline {
  private readonly options: RetrievalPipelineOptions;
  private readonly indexGuard: IndexReadinessGuard;

  constructor(options: RetrievalPipelineOptions) {
    this.options = options;
    this.indexGuard = new IndexReadinessGuard({
      store: options.store,
      lexical: options.lexical,
      vectorStore: options.vectorStore,
      embeddingModel: options.embeddingModel,
      embeddingNormalize: options.embeddingNormalize,
      embeddingMaxInputChars: options.embeddingMaxInputChars,
      embeddingQueryPrefix: options.embeddingQueryPrefix,
      embeddingDocumentPrefix: options.embeddingDocumentPrefix,
      chunkingHash: options.chunkingHash,
    });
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
    const rerankClient = this.options.rerankClient ?? null;
    const rerankResolution = resolveRerank(rerankClient, this.options.rerankEnabled, rerank);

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
      manifest = await this.indexGuard.check();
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
    let candidates: ReturnType<typeof materializeRetrievedChunks>;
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
      candidates = materializeRetrievedChunks(
        this.options.store,
        fused.slice(0, candidateDepth),
        documentCache,
      );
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
        const queryTokens = prepareLexicalQuery(trimmed, {
          stopwords: this.options.languageResource?.stopwords,
        });
        try {
          const result = await rerankCandidates({
            client: rerankClient,
            queryText: embeddingQueryText,
            queryTokens,
            queryHasExactIdentifiers: plan.useExactChannel,
            candidates,
            documentCache,
            signal,
          });
          orderedCandidates = result.ordered;
          emitTrace("rerank", "ok", rerankStart, {
            candidates: result.candidates,
            retries: result.retries,
          });
        } catch (error) {
          if (error instanceof RerankError) {
            emitTrace("rerank", "error", rerankStart, {
              code: error.code,
              retries: Math.max(0, (error.attempts ?? 1) - 1),
            });
          }
          throw error;
        }
      }
    } else {
      emitTrace("rerank", "skipped", startTrace(), { code: rerankResolution.skipCode });
    }

    const contextStart = startTrace();
    try {
      const tableGroupKeys = new Map<string, string>();
      const tableRowGroupKey = (candidate: RetrievedChunk): string | null => {
        if (candidate.chunkType !== "table_row") return null;
        const tableId = candidate.tableId;
        if (typeof tableId !== "string" || tableId.length === 0) return null;
        const cached = tableGroupKeys.get(tableId);
        if (cached !== undefined) return cached;
        const table = this.options.store.getTable(tableId);
        const caption = normalizeSearchText(table?.caption ?? "");
        const section = normalizeSearchText(candidate.sectionPath.at(-1) ?? "");
        const headerCells = this.options.store
          .getTableCells(tableId)
          .filter((cell) => cell.isHeader)
          .map((cell) => normalizeSearchText(cell.text))
          .filter((text) => text.length > 0);
        const headers = [...new Set(headerCells)].sort().join("|");
        const shape =
          table === null ? "" : `${table.headerRows}:${table.headerCols}:${table.nCols}`;
        const key =
          caption && headers
            ? `caption:${caption}|section:${section}|shape:${shape}|headers:${headers}`
            : `table:${tableId}`;
        tableGroupKeys.set(tableId, key);
        return key;
      };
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
        store: this.options.store,
        filters,
        excludedIds: new Set(hitsRetrieved.map((hit) => hit.chunkId)),
        metadataDocumentIds,
      });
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

  private searchExact(terms: string[], filters: SearchOptions["filters"]): RankedItem[] {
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
}
