import { QdrantClient } from "@qdrant/js-client-rest";
import { v5 as uuidv5 } from "uuid";
import type { ResolvedQdrantConfig } from "../../config/index.js";
import { VectorStoreError } from "../../errors.js";
import { clipText, redactSecrets } from "../../logging.js";
import type {
  CollectionSpec,
  VectorFilters,
  VectorHit,
  VectorPointRef,
  VectorQuery,
  VectorRecord,
  VectorStore,
} from "./types.js";

const POINT_NAMESPACE = "f8d0f6a4-2f6a-4f4f-9f6a-0f6a4f4f9f6a";

const TIMEOUT_CODES = new Set([
  "ETIMEDOUT",
  "ESOCKETTIMEDOUT",
  "UND_ERR_CONNECT_TIMEOUT",
  "UND_ERR_HEADERS_TIMEOUT",
  "UND_ERR_BODY_TIMEOUT",
]);

const NETWORK_CODES = new Set([
  "ECONNREFUSED",
  "ECONNRESET",
  "ENOTFOUND",
  "EAI_AGAIN",
  "EPIPE",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "ECONNABORTED",
  "UND_ERR_SOCKET",
  "UND_ERR_CLOSED",
  "UND_ERR_DESTROYED",
  "ERR_SOCKET_CLOSED",
]);

interface QdrantConditionLike {
  key: string;
  match?: { any?: Array<string | number> };
}

export interface QdrantFilterLike {
  must?: QdrantConditionLike[];
  must_not?: QdrantConditionLike[];
}

export interface QdrantPointLike {
  id: string;
  vector: number[];
  payload: Record<string, unknown>;
}

export interface QdrantScrollPointLike {
  id?: string | number;
  vector?: number[];
  payload?: unknown;
}

export interface QdrantScrollResultLike {
  points?: QdrantScrollPointLike[];
  next_page_offset?: unknown;
}

export interface QdrantCollectionInfoLike {
  points_count?: number | null;
  config?: {
    params?: {
      vectors?: unknown;
    };
  };
}

interface QdrantScoredPointLike {
  score?: number;
  payload?: unknown;
}

export interface QdrantQueryResultLike {
  points?: QdrantScoredPointLike[];
}

export interface QdrantClientLike {
  collectionExists(collection: string): Promise<{ exists: boolean } | boolean>;
  createCollection(
    collection: string,
    params: { vectors: { size: number; distance: "Cosine" } },
  ): Promise<unknown>;
  createPayloadIndex(
    collection: string,
    params: { wait: boolean; field_name: string; field_schema: "keyword" | "integer" },
  ): Promise<unknown>;
  getCollection(collection: string): Promise<QdrantCollectionInfoLike>;
  upsert(
    collection: string,
    params: { wait: boolean; points: QdrantPointLike[] },
  ): Promise<unknown>;
  query(
    collection: string,
    params: {
      query: number[];
      limit: number;
      filter?: QdrantFilterLike;
      with_payload: boolean;
      with_vector: boolean;
    },
  ): Promise<QdrantQueryResultLike>;
  delete(collection: string, params: { wait: boolean; points: string[] }): Promise<unknown>;
  scroll(
    collection: string,
    params: { limit: number; offset?: unknown; with_payload: true; with_vector: false },
  ): Promise<QdrantScrollResultLike>;
}

interface PayloadIndexSpec {
  field: string;
  schema: "keyword" | "integer";
}

const PAYLOAD_INDEXES: readonly PayloadIndexSpec[] = [
  { field: "chunk_id", schema: "keyword" },
  { field: "document_id", schema: "keyword" },
  { field: "chunk_type", schema: "keyword" },
  { field: "table_id", schema: "keyword" },
  { field: "pages", schema: "integer" },
];

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function formatErrorMessage(error: unknown): string {
  if (error instanceof Error && error.message.length > 0) return error.message;
  if (typeof error === "string") return error;
  if (isRecord(error) && typeof error.message === "string" && error.message.length > 0) {
    return error.message;
  }
  try {
    return JSON.stringify(error) ?? String(error);
  } catch {
    return String(error);
  }
}

function errorChain(error: unknown): unknown[] {
  const chain: unknown[] = [];
  let current: unknown = error;
  for (let depth = 0; depth < 5 && current !== undefined && current !== null; depth += 1) {
    chain.push(current);
    if (!isRecord(current) && !(current instanceof Error)) break;
    const cause = (current as { cause?: unknown }).cause;
    if (cause === current) break;
    current = cause;
  }
  return chain;
}

function readStatus(error: unknown): number | undefined {
  for (const item of errorChain(error)) {
    if (!isRecord(item) && !(item instanceof Error)) continue;
    const record = item as Record<string, unknown>;
    const response = isRecord(record.response) ? record.response : undefined;
    const candidates = [record.status, record.statusCode, response?.status, response?.statusCode];
    for (const candidate of candidates) {
      if (
        typeof candidate === "number" &&
        Number.isInteger(candidate) &&
        candidate >= 100 &&
        candidate <= 599
      ) {
        return candidate;
      }
    }
    const name = typeof record.name === "string" ? record.name.toLowerCase() : "";
    if (name.includes("resourceexhausted") || record.retry_after !== undefined) return 429;
    const message = formatErrorMessage(item);
    const unexpected = /unexpected response:\s*(\d{3})/i.exec(message);
    if (unexpected?.[1]) return Number(unexpected[1]);
  }
  return undefined;
}

function detectTransportFailure(error: unknown): { timedOut: boolean; network: boolean } {
  let timedOut = false;
  let network = false;
  for (const item of errorChain(error)) {
    if (item instanceof TypeError) network = true;
    if (isRecord(item) || item instanceof Error) {
      const record = item as Record<string, unknown>;
      if (typeof record.name === "string" && record.name.toLowerCase().includes("timeout")) {
        timedOut = true;
      }
      if (typeof record.code === "string") {
        if (TIMEOUT_CODES.has(record.code)) timedOut = true;
        if (NETWORK_CODES.has(record.code) || record.code.startsWith("UND_ERR_")) network = true;
      }
      if (record.syscall !== undefined || record.errno !== undefined) network = true;
    }
    const message = formatErrorMessage(item).toLowerCase();
    if (
      message.includes("fetch failed") ||
      message.includes("network") ||
      message.includes("econnrefused") ||
      message.includes("econnreset") ||
      message.includes("enotfound") ||
      message.includes("socket") ||
      message.includes("connection refused") ||
      message.includes("connection closed")
    ) {
      network = true;
    }
    if (message.includes("timed out") || message.includes("timeout")) timedOut = true;
  }
  return { timedOut, network };
}

function readVectorConfig(
  info: QdrantCollectionInfoLike | null | undefined,
): { size: number; distance: string } | null {
  const vectors = info?.config?.params?.vectors;
  if (!isRecord(vectors)) return null;
  if (
    typeof vectors.size === "number" &&
    Number.isFinite(vectors.size) &&
    typeof vectors.distance === "string"
  ) {
    return { size: vectors.size, distance: vectors.distance };
  }
  const values = Object.values(vectors).filter((value): value is Record<string, unknown> =>
    isRecord(value),
  );
  if (values.length === 1) {
    const only = values[0];
    if (
      only &&
      typeof only.size === "number" &&
      Number.isFinite(only.size) &&
      typeof only.distance === "string"
    ) {
      return { size: only.size, distance: only.distance };
    }
  }
  return null;
}

function offsetKey(offset: unknown): string {
  if (typeof offset === "string") return `s:${offset}`;
  if (typeof offset === "number") return `n:${offset}`;
  if (typeof offset === "boolean") return `b:${offset}`;
  try {
    return `j:${JSON.stringify(offset)}`;
  } catch {
    return `x:${String(offset)}`;
  }
}

function buildFilter(filters: VectorFilters | undefined): QdrantFilterLike | undefined {
  if (!filters) return undefined;
  const must: QdrantConditionLike[] = [];
  const mustNot: QdrantConditionLike[] = [];
  if (filters.documentIds && filters.documentIds.length > 0) {
    must.push({ key: "document_id", match: { any: [...filters.documentIds] } });
  }
  if (filters.chunkTypes && filters.chunkTypes.length > 0) {
    must.push({ key: "chunk_type", match: { any: [...filters.chunkTypes] } });
  }
  if (filters.excludeChunkTypes && filters.excludeChunkTypes.length > 0) {
    mustNot.push({ key: "chunk_type", match: { any: [...filters.excludeChunkTypes] } });
  }
  if (filters.pages && filters.pages.length > 0) {
    must.push({ key: "pages", match: { any: [...filters.pages] } });
  }
  if (must.length === 0 && mustNot.length === 0) return undefined;
  const filter: QdrantFilterLike = {};
  if (must.length > 0) filter.must = must;
  if (mustNot.length > 0) filter.must_not = mustNot;
  return filter;
}

export class QdrantVectorStore implements VectorStore {
  readonly name = "qdrant";
  readonly collection: string;
  private readonly client: QdrantClientLike;
  private readonly apiKey: string | undefined;

  constructor(config: ResolvedQdrantConfig, options: { client?: QdrantClientLike } = {}) {
    this.collection = config.collection;
    this.apiKey = config.apiKey;
    this.client =
      options.client ??
      (new QdrantClient({
        url: config.url,
        apiKey: config.apiKey,
        timeout: config.timeoutMs,
      }) as unknown as QdrantClientLike);
  }

  static pointId(documentId: string, chunkId: string, vectorHash: string): string {
    return uuidv5(`${documentId}:${chunkId}:${vectorHash}`, POINT_NAMESPACE);
  }

  async ensureCollection(spec: CollectionSpec): Promise<void> {
    await this.translate("ensureCollection", async () => {
      const existsRaw = await this.client.collectionExists(this.collection);
      const exists = typeof existsRaw === "boolean" ? existsRaw : existsRaw?.exists === true;
      if (exists) {
        const info = await this.client.getCollection(this.collection);
        const actual = readVectorConfig(info);
        if (!actual) {
          throw new VectorStoreError(
            `Qdrant ensureCollection on collection "${this.collection}" failed: unexpected vector configuration; expected a single vector with size ${spec.dimension} and Cosine distance`,
            { code: "collection_mismatch", retryable: false },
          );
        }
        if (actual.size !== spec.dimension || actual.distance.toLowerCase() !== "cosine") {
          throw new VectorStoreError(
            `Qdrant ensureCollection on collection "${this.collection}" failed: expected size ${spec.dimension} and Cosine distance, found size ${actual.size} and ${actual.distance} distance`,
            { code: "collection_mismatch", retryable: false },
          );
        }
        return;
      }

      await this.client.createCollection(this.collection, {
        vectors: { size: spec.dimension, distance: "Cosine" },
      });
      for (const index of PAYLOAD_INDEXES) {
        await this.client.createPayloadIndex(this.collection, {
          wait: true,
          field_name: index.field,
          field_schema: index.schema,
        });
      }
    });
  }

  async upsert(records: VectorRecord[]): Promise<void> {
    if (records.length === 0) return;
    const points: QdrantPointLike[] = records.map((record) => ({
      id: QdrantVectorStore.pointId(record.documentId, record.chunkId, record.vectorHash),
      vector: record.vector,
      payload: {
        chunk_id: record.payload.chunkId,
        document_id: record.payload.documentId,
        vector_hash: record.payload.vectorHash,
        chunk_type: record.payload.chunkType,
        pages: [...record.payload.pages],
        chunk_index: record.payload.chunkIndex,
        section_path: [...record.payload.sectionPath],
        block_ids: [...record.payload.blockIds],
        table_id: record.payload.tableId,
        row_index: record.payload.rowIndex,
        cell_ids: [...record.payload.cellIds],
        header_path: [...record.payload.headerPath],
        unit: record.payload.unit,
      },
    }));
    await this.translate("upsert", () =>
      this.client.upsert(this.collection, { wait: true, points }),
    );
  }

  async search(query: VectorQuery): Promise<VectorHit[]> {
    if (!(query.topK > 0)) return [];
    const filter = buildFilter(query.filters);
    return await this.translate("search", async () => {
      const params: {
        query: number[];
        limit: number;
        filter?: QdrantFilterLike;
        with_payload: boolean;
        with_vector: boolean;
      } = {
        query: query.vector,
        limit: query.topK,
        with_payload: true,
        with_vector: false,
      };
      if (filter) params.filter = filter;
      const result = await this.client.query(this.collection, params);
      const points = result?.points;
      if (!Array.isArray(points)) {
        throw new VectorStoreError(
          `Qdrant search on collection "${this.collection}" returned an invalid response: missing points array`,
          { code: "operation_failed", retryable: false },
        );
      }
      const hits: VectorHit[] = [];
      for (const point of points) {
        if (!isRecord(point)) continue;
        const payload = point.payload;
        if (!isRecord(payload)) continue;
        const chunkId = payload.chunk_id;
        if (typeof chunkId !== "string" || chunkId.length === 0) continue;
        const vectorHash = typeof payload.vector_hash === "string" ? payload.vector_hash : "";
        const score = point.score;
        if (typeof score !== "number" || !Number.isFinite(score)) continue;
        hits.push({ chunkId, vectorHash, score });
      }
      return hits;
    });
  }

  async delete(refs: VectorPointRef[]): Promise<void> {
    if (refs.length === 0) return;
    const points = refs.map((ref) =>
      QdrantVectorStore.pointId(ref.documentId, ref.chunkId, ref.vectorHash),
    );
    await this.translate("delete", () =>
      this.client.delete(this.collection, { wait: true, points }),
    );
  }

  async count(): Promise<number> {
    return await this.translate("count", async () => {
      const info = await this.client.getCollection(this.collection);
      return info?.points_count ?? 0;
    });
  }

  async listPointRefs(): Promise<VectorPointRef[]> {
    return await this.translate("listPointRefs", async () => {
      const refs: VectorPointRef[] = [];
      const limit = 256;
      let offset: unknown;
      const seenOffsets = new Set<string>();
      while (true) {
        const params: {
          limit: number;
          offset?: unknown;
          with_payload: true;
          with_vector: false;
        } = { limit, with_payload: true, with_vector: false };
        if (offset !== undefined) params.offset = offset;
        const result = await this.client.scroll(this.collection, params);
        const points = result?.points;
        if (!Array.isArray(points)) {
          throw new VectorStoreError(
            `Qdrant listPointRefs on collection "${this.collection}" returned an invalid response: missing points array`,
            { code: "operation_failed", retryable: false },
          );
        }
        for (const point of points) {
          if (!isRecord(point) || !isRecord(point.payload)) {
            throw new VectorStoreError(
              `Qdrant listPointRefs on collection "${this.collection}" returned a point without an object payload`,
              { code: "operation_failed", retryable: false },
            );
          }
          const documentId = point.payload.document_id;
          const chunkId = point.payload.chunk_id;
          const vectorHash = point.payload.vector_hash;
          if (
            typeof documentId !== "string" ||
            documentId.length === 0 ||
            typeof chunkId !== "string" ||
            chunkId.length === 0 ||
            typeof vectorHash !== "string" ||
            vectorHash.length === 0
          ) {
            throw new VectorStoreError(
              `Qdrant listPointRefs on collection "${this.collection}" returned a point with invalid document_id/chunk_id/vector_hash payload fields`,
              { code: "operation_failed", retryable: false },
            );
          }
          refs.push({ documentId, chunkId, vectorHash });
        }
        const nextOffset = result.next_page_offset;
        if (nextOffset === undefined || nextOffset === null) break;
        const nextKey = offsetKey(nextOffset);
        if (offset !== undefined && nextKey === offsetKey(offset)) break;
        if (seenOffsets.has(nextKey)) break;
        seenOffsets.add(nextKey);
        offset = nextOffset;
      }
      return refs;
    });
  }

  async close(): Promise<void> {
    return Promise.resolve();
  }

  private async translate<T>(operation: string, run: () => Promise<T>): Promise<T> {
    try {
      return await run();
    } catch (error) {
      if (error instanceof VectorStoreError) throw error;
      throw this.toVectorStoreError(operation, error);
    }
  }

  private toVectorStoreError(operation: string, error: unknown): VectorStoreError {
    const status = readStatus(error);
    const transport = detectTransportFailure(error);
    const retryable =
      status !== undefined
        ? status === 408 || status === 429 || status >= 500
        : transport.timedOut || transport.network;
    const code = retryable ? "unavailable" : "operation_failed";
    const detail = clipText(redactSecrets(formatErrorMessage(error), [this.apiKey]));
    const statusPart = status !== undefined ? ` with status ${status}` : "";
    return new VectorStoreError(
      `Qdrant ${operation} on collection "${this.collection}" failed${statusPart}: ${detail}`,
      { code, retryable, status, cause: error },
    );
  }
}
