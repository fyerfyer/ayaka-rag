import { QdrantClient } from "@qdrant/js-client-rest";
import { v5 as uuidv5 } from "uuid";
import type {
  CollectionSpec,
  VectorHit,
  VectorPointRef,
  VectorQuery,
  VectorRecord,
  VectorStore,
} from "../../../adapters.js";
import type { ResolvedQdrantConfig } from "../../../config/index.js";
import { VectorStoreError } from "../../../errors.js";
import { isRecord, toVectorStoreError } from "./errors.js";
import {
  buildFilter,
  offsetKey,
  PAYLOAD_INDEXES,
  POINT_REF_PAYLOAD_FIELDS,
  readVectorConfig,
  SEARCH_PAYLOAD_FIELDS,
} from "./filters.js";
import type { QdrantClientLike, QdrantFilterLike, QdrantPointLike } from "./types.js";

const POINT_NAMESPACE = "f8d0f6a4-2f6a-4f4f-9f6a-0f6a4f4f9f6a";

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

  async upsert(records: VectorRecord[], options?: { wait?: boolean }): Promise<void> {
    if (records.length === 0) return;
    const wait = options?.wait ?? true;
    const points: QdrantPointLike[] = records.map((record) => ({
      id: QdrantVectorStore.pointId(record.documentId, record.chunkId, record.vectorHash),
      vector: record.vector,
      payload: {
        chunk_id: record.payload.chunkId,
        document_id: record.payload.documentId,
        vector_hash: record.payload.vectorHash,
        chunk_type: record.payload.chunkType,
        pages: [...record.payload.pages],
      },
    }));
    await this.translate("upsert", () => this.client.upsert(this.collection, { wait, points }));
  }

  async search(query: VectorQuery): Promise<VectorHit[]> {
    if (!(query.topK > 0)) return [];
    const filter = buildFilter(query.filters);
    return await this.translate("search", async () => {
      const params: {
        query: number[];
        limit: number;
        filter?: QdrantFilterLike;
        with_payload: boolean | string[];
        with_vector: boolean;
      } = {
        query: query.vector,
        limit: query.topK,
        with_payload: [...SEARCH_PAYLOAD_FIELDS],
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
          with_payload: boolean | string[];
          with_vector: false;
        } = { limit, with_payload: [...POINT_REF_PAYLOAD_FIELDS], with_vector: false };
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
      throw toVectorStoreError(operation, error, this.collection, this.apiKey);
    }
  }
}
