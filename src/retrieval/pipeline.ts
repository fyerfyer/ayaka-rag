import { EmbeddingError, IndexNotReadyError, InvalidArgumentError } from "../errors.js";
import type { LexicalIndex } from "../indexing/lexical.js";
import type { VectorQuery, VectorStore } from "../indexing/vectorstores/types.js";
import {
  type Citation,
  type CitationLocator,
  type CitationSource,
  CONTRACT_VERSION,
  type Document,
  type EvidenceItem,
  type IndexManifest,
  type RetrievedChunk,
  type SearchFilters,
  type SearchOptions,
  type SearchResult,
  sha256Hex,
} from "../models.js";
import { analyzeQuery } from "../query/rules.js";
import type { EvidenceStore } from "../storage/evidence-store.js";
import { assertIndexCompatible } from "../storage/index-compat.js";
import { buildContext } from "./context.js";
import { type FusedHit, type RankedItem, reciprocalRankFusion } from "./fusion.js";

export interface RetrievalEmbedder {
  embed(texts: string[], options?: { signal?: AbortSignal }): Promise<number[][]>;
}

export interface RetrievalPipelineOptions {
  store: EvidenceStore;
  lexical: LexicalIndex;
  vectorStore: VectorStore;
  embedder: RetrievalEmbedder;
  embeddingModel: string;
  embeddingNormalize: boolean;
  chunkingHash: string;
  defaultTopK: number;
  defaultMaxContextChars: number;
}

interface ValidatedSearchOptions {
  topK: number;
  maxContextChars: number;
  filters: SearchFilters | undefined;
}

const KNOWN_FILTER_KEYS = new Set(["documentIds", "pages", "chunkTypes", "excludeChunkTypes"]);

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
  const chunkTypes = validateStringArray(value.chunkTypes, "chunkTypes");
  if (chunkTypes !== undefined) filters.chunkTypes = chunkTypes;
  const excludeChunkTypes = validateStringArray(value.excludeChunkTypes, "excludeChunkTypes");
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
  return filters;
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
  const filters = validateFilters(options?.filters);
  return { topK, maxContextChars, filters };
}

function validateEmbeddingResponse(rows: unknown, expectedDimension: number): number[] {
  if (!Array.isArray(rows) || rows.length !== 1) {
    throw new EmbeddingError("Embedder must return exactly one embedding vector for the query", {
      code: "invalid_response",
    });
  }
  const row: unknown = rows[0];
  if (!Array.isArray(row)) {
    throw new EmbeddingError("Embedder returned a non-array embedding vector", {
      code: "invalid_response",
    });
  }
  const vector: number[] = [];
  for (const value of row) {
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

function toEvidenceItem(chunk: RetrievedChunk, document: Document): EvidenceItem {
  const source: CitationSource = {
    uri: document.sourcePath,
    filename: document.filename,
    contentHash: document.sourceHash,
  };
  if (document.parserVersion) {
    source.parserVersion = document.parserVersion;
  }
  const locator: CitationLocator = {
    pages: [...chunk.pages],
    sectionPath: [...chunk.sectionPath],
    blockIds: [...chunk.blockIds],
  };
  const citation: Citation = {
    id: chunk.chunkId,
    documentId: chunk.documentId,
    chunkId: chunk.chunkId,
    title: document.title,
    source,
    locator,
  };
  return {
    citation,
    content: chunk.text,
    chunkType: chunk.chunkType,
    rank: chunk.rank,
    scores: {
      fused: chunk.score,
      channels: { ...chunk.scores.channels },
    },
  };
}

export class RetrievalPipeline {
  private readonly options: RetrievalPipelineOptions;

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
    const { topK, maxContextChars, filters } = validateSearchOptions(
      options,
      this.options.defaultTopK,
      this.options.defaultMaxContextChars,
    );

    const manifest = await this.validateIndexReady();
    const allowedIds = filters !== undefined ? this.options.store.filterChunkIds(filters) : null;
    if (allowedIds !== null && allowedIds.size === 0) {
      return {
        contractVersion: CONTRACT_VERSION,
        query: trimmed,
        indexVersion: manifest.indexVersion,
        hits: [],
        context: [],
      };
    }

    const plan = analyzeQuery(trimmed);
    const channelTopK = Math.max(40, topK);
    // Start the embedding network request before doing independent local lexical work.
    const embeddingPromise = this.options.embedder.embed([trimmed]);
    // Local synchronous work below may throw before awaiting; mark the promise as handled so a
    // later rejection cannot surface as an unhandled rejection.
    embeddingPromise.catch(() => {});
    const lexicalHits: RankedItem[] = this.options.lexical.search(trimmed, channelTopK, {
      allowedIds: allowedIds ?? undefined,
    });
    const exactHits: RankedItem[] =
      plan.useExactChannel && plan.exactTerms.length > 0
        ? this.searchExact(plan.exactTerms, allowedIds)
        : [];
    const embeddingRows = await embeddingPromise;
    const queryVector = validateEmbeddingResponse(embeddingRows, manifest.embedding.dimension);

    const denseQuery: VectorQuery = { vector: queryVector, topK: channelTopK };
    if (filters !== undefined) {
      denseQuery.filters = filters;
    }
    const rawDenseHits = await this.options.vectorStore.search(denseQuery);
    const denseChunks = new Map(
      this.options.store
        .getChunksByIds(rawDenseHits.map((hit) => hit.chunkId))
        .map((chunk) => [chunk.id, chunk]),
    );
    const denseHits: RankedItem[] = [];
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

    const lists: Record<string, RankedItem[]> = {};
    if (denseHits.length > 0) lists.dense = denseHits;
    if (lexicalHits.length > 0) lists.lexical = lexicalHits;
    if (exactHits.length > 0) lists.exact_lexical = exactHits;
    const fused = reciprocalRankFusion(lists, {
      k: 60,
      weights: { dense: 1.0, lexical: 1.0, exact_lexical: 1.2 },
    });

    const documentCache = new Map<string, Document>();
    const retrieved = this.materialize(fused.slice(0, Math.max(30, topK)), documentCache);
    const hitsRetrieved = retrieved.slice(0, topK);
    const contextRetrieved = buildContext(hitsRetrieved, {
      maxChunks: 10,
      maxChars: maxContextChars,
    }).context;

    const mapItem = (chunk: RetrievedChunk): EvidenceItem => {
      const document = documentCache.get(chunk.documentId);
      if (document === undefined) {
        throw new IndexNotReadyError(
          `Chunk ${chunk.chunkId} references missing document ${chunk.documentId}; rebuild the index`,
          { code: "index_stale" },
        );
      }
      return toEvidenceItem(chunk, document);
    };

    return {
      contractVersion: CONTRACT_VERSION,
      query: trimmed,
      indexVersion: manifest.indexVersion,
      hits: hitsRetrieved.map(mapItem),
      context: contextRetrieved.map(mapItem),
    };
  }

  private async validateIndexReady(): Promise<IndexManifest> {
    const { store, lexical, vectorStore } = this.options;
    const manifest = store.getManifest();
    if (manifest === null) {
      throw new IndexNotReadyError("Index manifest is missing; ingest documents before searching", {
        code: "index_missing",
      });
    }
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
      requirePositiveDimension: true,
      chunkingHash: this.options.chunkingHash,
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
    return manifest;
  }

  private searchExact(terms: string[], allowedIds: ReadonlySet<string> | null): RankedItem[] {
    const byChunkId = new Map<string, RankedItem>();
    for (const term of terms) {
      const hits = this.options.lexical.searchPhrase(term, 20, {
        allowedIds: allowedIds ?? undefined,
      });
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
        tableIds: [],
        cellIds: [...(chunk.cellIds as string[])],
        headerPath: [...(chunk.headerPath as string[])],
        unit: chunk.unit,
        scores: { channels: { ...fusedHit.stageScores } },
        metadata: { chunkIndex: chunk.chunkIndex },
      });
    }
    return retrieved;
  }
}
