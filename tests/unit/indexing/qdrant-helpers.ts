import { expect } from "vitest";
import type { VectorPayload, VectorRecord } from "../../../src/adapters.js";
import type { ResolvedQdrantConfig } from "../../../src/config/index.js";
import { VectorStoreError } from "../../../src/errors.js";
import {
  type QdrantClientLike,
  type QdrantCollectionInfoLike,
  type QdrantFilterLike,
  type QdrantPointLike,
  type QdrantQueryResultLike,
  type QdrantScrollResultLike,
  QdrantVectorStore,
} from "../../../src/indexing/vectorstores/qdrant/index.js";

export type FailureMethod =
  | "collectionExists"
  | "createCollection"
  | "createPayloadIndex"
  | "getCollection"
  | "upsert"
  | "query"
  | "delete"
  | "scroll";

export type QdrantCall =
  | { method: "collectionExists"; collection: string }
  | {
      method: "createCollection";
      collection: string;
      params: { vectors: { size: number; distance: "Cosine" } };
    }
  | {
      method: "createPayloadIndex";
      collection: string;
      params: { wait: boolean; field_name: string; field_schema: "keyword" | "integer" };
    }
  | { method: "getCollection"; collection: string }
  | { method: "upsert"; collection: string; params: { wait: boolean; points: QdrantPointLike[] } }
  | {
      method: "query";
      collection: string;
      params: {
        query: number[];
        limit: number;
        filter?: QdrantFilterLike;
        with_payload: boolean | string[];
        with_vector: boolean;
      };
    }
  | { method: "delete"; collection: string; params: { wait: boolean; points: string[] } }
  | {
      method: "scroll";
      collection: string;
      params: {
        limit: number;
        offset?: unknown;
        with_payload: boolean | string[];
        with_vector: false;
      };
    };

export class FakeQdrantClient implements QdrantClientLike {
  existsResult: { exists: boolean } | boolean = { exists: false };
  collectionInfo: QdrantCollectionInfoLike = {
    points_count: 0,
    config: { params: { vectors: { size: 4, distance: "Cosine" } } },
  };
  queryResult: QdrantQueryResultLike = { points: [] };
  scrollResults: QdrantScrollResultLike[] = [];
  private scrollIndex = 0;
  calls: QdrantCall[] = [];
  failOn: Partial<Record<FailureMethod, unknown>> = {};

  private check(method: FailureMethod): void {
    const error = this.failOn[method];
    if (error !== undefined) throw error;
  }

  async collectionExists(collection: string): Promise<{ exists: boolean } | boolean> {
    this.calls.push({ method: "collectionExists", collection });
    this.check("collectionExists");
    return this.existsResult;
  }

  async createCollection(
    collection: string,
    params: { vectors: { size: number; distance: "Cosine" } },
  ): Promise<unknown> {
    this.calls.push({ method: "createCollection", collection, params });
    this.check("createCollection");
    return true;
  }

  async createPayloadIndex(
    collection: string,
    params: { wait: boolean; field_name: string; field_schema: "keyword" | "integer" },
  ): Promise<unknown> {
    this.calls.push({ method: "createPayloadIndex", collection, params });
    this.check("createPayloadIndex");
    return { status: "completed" };
  }

  async getCollection(collection: string): Promise<QdrantCollectionInfoLike> {
    this.calls.push({ method: "getCollection", collection });
    this.check("getCollection");
    return this.collectionInfo;
  }

  async upsert(
    collection: string,
    params: { wait: boolean; points: QdrantPointLike[] },
  ): Promise<unknown> {
    this.calls.push({ method: "upsert", collection, params });
    this.check("upsert");
    return { status: "completed" };
  }

  async query(
    collection: string,
    params: {
      query: number[];
      limit: number;
      filter?: QdrantFilterLike;
      with_payload: boolean | string[];
      with_vector: boolean;
    },
  ): Promise<QdrantQueryResultLike> {
    this.calls.push({ method: "query", collection, params });
    this.check("query");
    return this.queryResult;
  }

  async delete(collection: string, params: { wait: boolean; points: string[] }): Promise<unknown> {
    this.calls.push({ method: "delete", collection, params });
    this.check("delete");
    return { status: "completed" };
  }

  async scroll(
    collection: string,
    params: {
      limit: number;
      offset?: unknown;
      with_payload: boolean | string[];
      with_vector: false;
    },
  ): Promise<QdrantScrollResultLike> {
    this.calls.push({ method: "scroll", collection, params });
    this.check("scroll");
    const result = this.scrollResults[this.scrollIndex];
    this.scrollIndex += 1;
    return result ?? { points: [], next_page_offset: null };
  }
}

export function callsOf<M extends QdrantCall["method"]>(
  client: FakeQdrantClient,
  method: M,
): Array<Extract<QdrantCall, { method: M }>> {
  return client.calls.filter(
    (call): call is Extract<QdrantCall, { method: M }> => call.method === method,
  );
}

export function qdrantConfig(overrides: Partial<ResolvedQdrantConfig> = {}): ResolvedQdrantConfig {
  return {
    url: "http://qdrant.test:6333",
    collection: "ayaka_test",
    timeoutMs: 5_000,
    ...overrides,
  };
}

export function createStore(fake: FakeQdrantClient, overrides: Partial<ResolvedQdrantConfig> = {}) {
  const config = qdrantConfig(overrides);
  return { store: new QdrantVectorStore(config, { client: fake }), config };
}

export function makeRecord(
  options: {
    documentId?: string;
    chunkId?: string;
    vectorHash?: string;
    vector?: number[];
    payload?: Partial<VectorPayload>;
  } = {},
): VectorRecord {
  const documentId = options.documentId ?? "d1";
  const chunkId = options.chunkId ?? "c1";
  const vectorHash = options.vectorHash ?? `h-${chunkId}`;
  return {
    documentId,
    chunkId,
    vectorHash,
    vector: options.vector ?? [0.1, 0.2, 0.3, 0.4],
    payload: {
      documentId,
      chunkId,
      vectorHash,
      chunkType: "text",
      pages: [1, 2],
      chunkIndex: 0,
      sectionPath: ["Intro"],
      blockIds: ["b1"],
      tableId: null,
      rowIndex: null,
      cellIds: [],
      headerPath: [],
      unit: "",
      ...options.payload,
    },
  };
}

export async function captureVectorError(
  action: () => Promise<unknown>,
): Promise<VectorStoreError> {
  try {
    await action();
  } catch (error) {
    expect(error).toBeInstanceOf(VectorStoreError);
    return error as VectorStoreError;
  }
  throw new Error("expected action to reject");
}
