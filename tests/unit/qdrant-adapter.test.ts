import { describe, expect, it } from "vitest";
import type { ResolvedQdrantConfig } from "../../src/config/index.js";
import { VectorStoreError } from "../../src/errors.js";
import {
  type QdrantClientLike,
  type QdrantCollectionInfoLike,
  type QdrantFilterLike,
  type QdrantPointLike,
  type QdrantQueryResultLike,
  type QdrantScrollResultLike,
  QdrantVectorStore,
} from "../../src/indexing/vectorstores/qdrant.js";
import type { VectorPayload, VectorRecord } from "../../src/indexing/vectorstores/types.js";

type FailureMethod =
  | "collectionExists"
  | "createCollection"
  | "createPayloadIndex"
  | "getCollection"
  | "upsert"
  | "query"
  | "delete"
  | "scroll";

type QdrantCall =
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
        with_payload: boolean;
        with_vector: boolean;
      };
    }
  | { method: "delete"; collection: string; params: { wait: boolean; points: string[] } }
  | {
      method: "scroll";
      collection: string;
      params: { limit: number; offset?: unknown; with_payload: true; with_vector: false };
    };

class FakeQdrantClient implements QdrantClientLike {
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
      with_payload: boolean;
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
    params: { limit: number; offset?: unknown; with_payload: true; with_vector: false },
  ): Promise<QdrantScrollResultLike> {
    this.calls.push({ method: "scroll", collection, params });
    this.check("scroll");
    const result = this.scrollResults[this.scrollIndex];
    this.scrollIndex += 1;
    return result ?? { points: [], next_page_offset: null };
  }
}

function callsOf<M extends QdrantCall["method"]>(
  client: FakeQdrantClient,
  method: M,
): Array<Extract<QdrantCall, { method: M }>> {
  return client.calls.filter(
    (call): call is Extract<QdrantCall, { method: M }> => call.method === method,
  );
}

function qdrantConfig(overrides: Partial<ResolvedQdrantConfig> = {}): ResolvedQdrantConfig {
  return {
    url: "http://qdrant.test:6333",
    collection: "ayaka_test",
    timeoutMs: 5_000,
    ...overrides,
  };
}

function createStore(fake: FakeQdrantClient, overrides: Partial<ResolvedQdrantConfig> = {}) {
  const config = qdrantConfig(overrides);
  return { store: new QdrantVectorStore(config, { client: fake }), config };
}

function makeRecord(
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

async function captureVectorError(action: () => Promise<unknown>): Promise<VectorStoreError> {
  try {
    await action();
  } catch (error) {
    expect(error).toBeInstanceOf(VectorStoreError);
    return error as VectorStoreError;
  }
  throw new Error("expected action to reject");
}

describe("QdrantVectorStore", () => {
  it("exposes name/collection and deterministic uuid v5 point IDs", () => {
    const fake = new FakeQdrantClient();
    const { store } = createStore(fake);
    expect(store.name).toBe("qdrant");
    expect(store.collection).toBe("ayaka_test");
    expect(QdrantVectorStore.pointId("doc-abc", "chunk-1", "hash-1")).toBe(
      "2810f4aa-2108-5759-b13b-bcaf2245b827",
    );
    expect(QdrantVectorStore.pointId("doc-abc", "chunk-1", "hash-1")).toBe(
      QdrantVectorStore.pointId("doc-abc", "chunk-1", "hash-1"),
    );
    expect(QdrantVectorStore.pointId("doc-abc", "chunk-1", "hash-1")).not.toBe(
      QdrantVectorStore.pointId("doc-abc", "chunk-2", "hash-1"),
    );
    expect(QdrantVectorStore.pointId("doc-abc", "chunk-1", "hash-1")).not.toBe(
      QdrantVectorStore.pointId("doc-abc", "chunk-1", "hash-2"),
    );
  });

  it("creates a missing collection with Cosine vectors and payload indexes", async () => {
    const fake = new FakeQdrantClient();
    fake.existsResult = { exists: false };
    const { store } = createStore(fake);
    await store.ensureCollection({ name: "ignored", dimension: 4, distance: "cosine" });

    expect(callsOf(fake, "collectionExists")).toEqual([
      { method: "collectionExists", collection: "ayaka_test" },
    ]);
    expect(callsOf(fake, "createCollection")).toEqual([
      {
        method: "createCollection",
        collection: "ayaka_test",
        params: { vectors: { size: 4, distance: "Cosine" } },
      },
    ]);
    expect(callsOf(fake, "createPayloadIndex").map((call) => call.params)).toEqual([
      { wait: true, field_name: "chunk_id", field_schema: "keyword" },
      { wait: true, field_name: "document_id", field_schema: "keyword" },
      { wait: true, field_name: "chunk_type", field_schema: "keyword" },
      { wait: true, field_name: "table_id", field_schema: "keyword" },
      { wait: true, field_name: "pages", field_schema: "integer" },
    ]);
    expect(callsOf(fake, "delete")).toHaveLength(0);
  });

  it("accepts an existing compatible collection without recreating it", async () => {
    const fake = new FakeQdrantClient();
    fake.existsResult = { exists: true };
    fake.collectionInfo = {
      points_count: 3,
      config: { params: { vectors: { size: 4, distance: "Cosine" } } },
    };
    const { store } = createStore(fake);
    await store.ensureCollection({ name: "ayaka_test", dimension: 4, distance: "cosine" });
    expect(callsOf(fake, "getCollection")).toHaveLength(1);
    expect(callsOf(fake, "createCollection")).toHaveLength(0);
    expect(callsOf(fake, "createPayloadIndex")).toHaveLength(0);
    expect(callsOf(fake, "delete")).toHaveLength(0);

    const namedFake = new FakeQdrantClient();
    namedFake.existsResult = true;
    namedFake.collectionInfo = {
      points_count: 1,
      config: { params: { vectors: { default: { size: 4, distance: "Cosine" } } } },
    };
    const namedStore = createStore(namedFake).store;
    await namedStore.ensureCollection({ name: "ayaka_test", dimension: 4, distance: "cosine" });
    expect(callsOf(namedFake, "getCollection")).toHaveLength(1);
    expect(callsOf(namedFake, "createCollection")).toHaveLength(0);
  });

  it("rejects incompatible existing collections without deleting them", async () => {
    const incompatibleInfos: QdrantCollectionInfoLike[] = [
      { config: { params: { vectors: { size: 8, distance: "Cosine" } } } },
      { config: { params: { vectors: { size: 4, distance: "Dot" } } } },
      { config: { params: { vectors: { size: 4, distance: "Euclid" } } } },
      { config: { params: { vectors: null } } },
      { config: { params: { vectors: [] } } },
      {
        config: {
          params: {
            vectors: {
              first: { size: 4, distance: "Cosine" },
              second: { size: 4, distance: "Cosine" },
            },
          },
        },
      },
      {},
    ];

    for (const info of incompatibleInfos) {
      const fake = new FakeQdrantClient();
      fake.existsResult = { exists: true };
      fake.collectionInfo = info;
      const { store } = createStore(fake);
      const error = await captureVectorError(() =>
        store.ensureCollection({ name: "ayaka_test", dimension: 4, distance: "cosine" }),
      );
      expect(error.code).toBe("collection_mismatch");
      expect(error.retryable).toBe(false);
      expect(error.status).toBeUndefined();
      expect(error.message).toContain("ensureCollection");
      expect(error.message).toContain("ayaka_test");
      expect(callsOf(fake, "createCollection")).toHaveLength(0);
      expect(callsOf(fake, "createPayloadIndex")).toHaveLength(0);
      expect(callsOf(fake, "delete")).toHaveLength(0);
    }
  });

  it("upserts deterministic points with snake_case payloads", async () => {
    const fake = new FakeQdrantClient();
    const { store } = createStore(fake);
    const first = makeRecord();
    const second = makeRecord({
      documentId: "d2",
      chunkId: "c2",
      vector: [1, 0, 0, 0],
      payload: {
        chunkType: "text",
        pages: [1, 3],
        chunkIndex: 7,
        sectionPath: ["A", "B"],
        blockIds: ["b1", "b2"],
        tableId: "tbl-1",
        rowIndex: 2,
        cellIds: ["cell-1"],
        headerPath: ["Header 1"],
        unit: "USD",
      },
    });

    await store.upsert([first, second]);

    const upsertCalls = callsOf(fake, "upsert");
    expect(upsertCalls).toHaveLength(1);
    expect(upsertCalls[0]?.collection).toBe("ayaka_test");
    expect(upsertCalls[0]?.params.wait).toBe(true);
    const points = upsertCalls[0]?.params.points ?? [];
    expect(points).toHaveLength(2);
    expect(points[0]).toEqual({
      id: QdrantVectorStore.pointId("d1", "c1", "h-c1"),
      vector: [0.1, 0.2, 0.3, 0.4],
      payload: {
        chunk_id: "c1",
        document_id: "d1",
        vector_hash: "h-c1",
        chunk_type: "text",
        pages: [1, 2],
        chunk_index: 0,
        section_path: ["Intro"],
        block_ids: ["b1"],
        table_id: null,
        row_index: null,
        cell_ids: [],
        header_path: [],
        unit: "",
      },
    });
    expect(points[1]).toEqual({
      id: QdrantVectorStore.pointId("d2", "c2", "h-c2"),
      vector: [1, 0, 0, 0],
      payload: {
        chunk_id: "c2",
        document_id: "d2",
        vector_hash: "h-c2",
        chunk_type: "text",
        pages: [1, 3],
        chunk_index: 7,
        section_path: ["A", "B"],
        block_ids: ["b1", "b2"],
        table_id: "tbl-1",
        row_index: 2,
        cell_ids: ["cell-1"],
        header_path: ["Header 1"],
        unit: "USD",
      },
    });
    expect(points[0]?.payload).not.toHaveProperty("chunkId");
    expect(points[0]?.payload).not.toHaveProperty("documentId");

    await store.upsert([]);
    expect(callsOf(fake, "upsert")).toHaveLength(1);
  });

  it("searches with must/must_not filters and skips malformed points", async () => {
    const fake = new FakeQdrantClient();
    fake.queryResult = {
      points: [
        { score: 0.9, payload: { chunk_id: "c1", vector_hash: "h1" } },
        { score: 0.8, payload: {} },
        { score: 0.7 },
        { score: 0.6, payload: { chunk_id: 123 } },
        { score: 0.5, payload: { chunk_id: "c2", vector_hash: "h2" } },
      ],
    };
    const { store } = createStore(fake);

    const hits = await store.search({
      vector: [1, 2, 3, 4],
      topK: 5,
      filters: {
        documentIds: ["d1", "d2"],
        chunkTypes: ["text"],
        excludeChunkTypes: ["aside"],
        pages: [1, 3],
      },
    });

    expect(hits).toEqual([
      { chunkId: "c1", vectorHash: "h1", score: 0.9 },
      { chunkId: "c2", vectorHash: "h2", score: 0.5 },
    ]);
    const queryCalls = callsOf(fake, "query");
    expect(queryCalls).toHaveLength(1);
    expect(queryCalls[0]?.collection).toBe("ayaka_test");
    expect(queryCalls[0]?.params).toEqual({
      query: [1, 2, 3, 4],
      limit: 5,
      filter: {
        must: [
          { key: "document_id", match: { any: ["d1", "d2"] } },
          { key: "chunk_type", match: { any: ["text"] } },
          { key: "pages", match: { any: [1, 3] } },
        ],
        must_not: [{ key: "chunk_type", match: { any: ["aside"] } }],
      },
      with_payload: true,
      with_vector: false,
    });
  });

  it("builds partial filters, omits empty filters and short-circuits topK <= 0", async () => {
    const fake = new FakeQdrantClient();
    fake.queryResult = { points: [] };
    const { store } = createStore(fake);

    await store.search({ vector: [1, 0, 0, 0], topK: 2, filters: { documentIds: ["d1"] } });
    await store.search({
      vector: [1, 0, 0, 0],
      topK: 2,
      filters: { excludeChunkTypes: ["aside"] },
    });
    await store.search({
      vector: [1, 0, 0, 0],
      topK: 2,
      filters: { documentIds: [], pages: [] },
    });
    await store.search({ vector: [1, 0, 0, 0], topK: 2 });

    const queryCalls = callsOf(fake, "query");
    expect(queryCalls).toHaveLength(4);
    expect(queryCalls[0]?.params.filter).toEqual({
      must: [{ key: "document_id", match: { any: ["d1"] } }],
    });
    expect(queryCalls[1]?.params.filter).toEqual({
      must_not: [{ key: "chunk_type", match: { any: ["aside"] } }],
    });
    expect(queryCalls[2]?.params.filter).toBeUndefined();
    expect(queryCalls[3]?.params.filter).toBeUndefined();

    await expect(store.search({ vector: [1, 0, 0, 0], topK: 0 })).resolves.toEqual([]);
    await expect(store.search({ vector: [1, 0, 0, 0], topK: -2 })).resolves.toEqual([]);
    expect(callsOf(fake, "query")).toHaveLength(4);
  });

  it("deletes points by deterministic IDs, skips empty deletes and counts points", async () => {
    const fake = new FakeQdrantClient();
    fake.collectionInfo = { points_count: 7 };
    const { store } = createStore(fake);

    await store.delete([
      { documentId: "d1", chunkId: "c1", vectorHash: "h-c1" },
      { documentId: "d2", chunkId: "c2", vectorHash: "h-c2" },
    ]);
    await store.delete([]);

    expect(callsOf(fake, "delete")).toEqual([
      {
        method: "delete",
        collection: "ayaka_test",
        params: {
          wait: true,
          points: [
            QdrantVectorStore.pointId("d1", "c1", "h-c1"),
            QdrantVectorStore.pointId("d2", "c2", "h-c2"),
          ],
        },
      },
    ]);
    await expect(store.count()).resolves.toBe(7);
    fake.collectionInfo = { points_count: null };
    await expect(store.count()).resolves.toBe(0);
    fake.collectionInfo = {};
    await expect(store.count()).resolves.toBe(0);
    await expect(store.close()).resolves.toBeUndefined();
  });

  it("translates HTTP status errors with retryable classification and preserved cause", async () => {
    const cases: Array<{
      error: unknown;
      status: number;
      retryable: boolean;
      code: string;
    }> = [
      {
        error: Object.assign(new Error("service unavailable"), { status: 503 }),
        status: 503,
        retryable: true,
        code: "unavailable",
      },
      {
        error: { message: "rate limited", response: { status: 429 } },
        status: 429,
        retryable: true,
        code: "unavailable",
      },
      {
        error: { message: "request timeout", response: { status: 408 } },
        status: 408,
        retryable: true,
        code: "unavailable",
      },
      {
        error: Object.assign(new Error("gateway"), { response: { status: 500 } }),
        status: 500,
        retryable: true,
        code: "unavailable",
      },
      {
        error: Object.assign(new Error("forbidden"), { response: { status: 403 } }),
        status: 403,
        retryable: false,
        code: "operation_failed",
      },
      {
        error: Object.assign(new Error("bad request"), { status: 400 }),
        status: 400,
        retryable: false,
        code: "operation_failed",
      },
    ];

    for (const testCase of cases) {
      const fake = new FakeQdrantClient();
      fake.failOn.upsert = testCase.error;
      const { store } = createStore(fake);
      const error = await captureVectorError(() => store.upsert([makeRecord()]));
      expect(error.code).toBe(testCase.code);
      expect(error.retryable).toBe(testCase.retryable);
      expect(error.status).toBe(testCase.status);
      expect(error.cause).toBe(testCase.error);
      expect(error.message).toContain("upsert");
      expect(error.message).toContain("ayaka_test");
    }
  });

  it("translates network, timeout and generic errors without status", async () => {
    const networkCause = Object.assign(new Error("connect ECONNREFUSED"), {
      code: "ECONNREFUSED",
    });
    const networkError = new TypeError("fetch failed", { cause: networkCause });
    const networkFake = new FakeQdrantClient();
    networkFake.failOn.upsert = networkError;
    const networkStore = createStore(networkFake).store;
    const networkFailure = await captureVectorError(() => networkStore.upsert([makeRecord()]));
    expect(networkFailure.code).toBe("unavailable");
    expect(networkFailure.retryable).toBe(true);
    expect(networkFailure.status).toBeUndefined();
    expect(networkFailure.cause).toBe(networkError);

    const timeoutError = Object.assign(new Error("Qdrant request timed out"), {
      name: "QdrantClientTimeoutError",
    });
    const timeoutFake = new FakeQdrantClient();
    timeoutFake.failOn.upsert = timeoutError;
    const timeoutFailure = await captureVectorError(() =>
      createStore(timeoutFake).store.upsert([makeRecord()]),
    );
    expect(timeoutFailure.code).toBe("unavailable");
    expect(timeoutFailure.retryable).toBe(true);
    expect(timeoutFailure.cause).toBe(timeoutError);

    const genericFake = new FakeQdrantClient();
    const genericError = new Error("boom");
    genericFake.failOn.upsert = genericError;
    const genericFailure = await captureVectorError(() =>
      createStore(genericFake).store.upsert([makeRecord()]),
    );
    expect(genericFailure.code).toBe("operation_failed");
    expect(genericFailure.retryable).toBe(false);
    expect(genericFailure.status).toBeUndefined();
    expect(genericFailure.cause).toBe(genericError);
  });

  it("truncates error details and redacts the API key", async () => {
    const apiKey = "qdrant-secret-key";
    const fake = new FakeQdrantClient();
    fake.failOn.query = new Error(`key ${apiKey} ${"q".repeat(2_000)}`);
    const { store } = createStore(fake, { apiKey });
    const error = await captureVectorError(() => store.search({ vector: [1, 0, 0, 0], topK: 3 }));
    expect(error.message).toContain("search");
    expect(error.message).toContain("ayaka_test");
    expect(error.message).not.toContain(apiKey);
    expect(error.message).not.toContain("q".repeat(600));
    expect(error.message).toContain("q".repeat(50));
  });

  it("translates failures for every operation", async () => {
    const ensureFake = new FakeQdrantClient();
    ensureFake.failOn.collectionExists = Object.assign(new Error("down"), { status: 503 });
    const ensureError = await captureVectorError(() =>
      createStore(ensureFake).store.ensureCollection({
        name: "ayaka_test",
        dimension: 4,
        distance: "cosine",
      }),
    );
    expect(ensureError.code).toBe("unavailable");
    expect(ensureError.retryable).toBe(true);
    expect(ensureError.message).toContain("ensureCollection");
    expect(ensureError.message).toContain("ayaka_test");

    const searchFake = new FakeQdrantClient();
    searchFake.failOn.query = Object.assign(new Error("bad filter"), { status: 400 });
    const searchError = await captureVectorError(() =>
      createStore(searchFake).store.search({ vector: [1, 0, 0, 0], topK: 3 }),
    );
    expect(searchError.code).toBe("operation_failed");
    expect(searchError.retryable).toBe(false);
    expect(searchError.message).toContain("search");

    const deleteFake = new FakeQdrantClient();
    deleteFake.failOn.delete = new TypeError("fetch failed");
    const deleteError = await captureVectorError(() =>
      createStore(deleteFake).store.delete([
        { documentId: "d1", chunkId: "c1", vectorHash: "h-c1" },
      ]),
    );
    expect(deleteError.code).toBe("unavailable");
    expect(deleteError.retryable).toBe(true);
    expect(deleteError.message).toContain("delete");

    const countFake = new FakeQdrantClient();
    countFake.failOn.getCollection = Object.assign(new Error("server down"), { status: 500 });
    const countError = await captureVectorError(() => createStore(countFake).store.count());
    expect(countError.code).toBe("unavailable");
    expect(countError.retryable).toBe(true);
    expect(countError.message).toContain("count");

    const malformedFake = new FakeQdrantClient();
    malformedFake.queryResult = {};
    const malformedError = await captureVectorError(() =>
      createStore(malformedFake).store.search({ vector: [1, 0, 0, 0], topK: 3 }),
    );
    expect(malformedError.code).toBe("operation_failed");
    expect(malformedError.retryable).toBe(false);
    expect(malformedError.message).toContain("search");
  });

  it("lists point refs across scroll pages with strict payload validation", async () => {
    const fake = new FakeQdrantClient();
    fake.scrollResults = [
      {
        points: [
          {
            id: "p1",
            payload: { document_id: "doc-1", chunk_id: "c-1", vector_hash: "h-1" },
          },
          {
            id: "p2",
            payload: { document_id: "doc-1", chunk_id: "c-2", vector_hash: "h-2" },
          },
        ],
        next_page_offset: "opaque-page-2",
      },
      {
        points: [
          {
            id: "p3",
            payload: { document_id: "doc-2", chunk_id: "c-3", vector_hash: "h-3" },
          },
        ],
        next_page_offset: null,
      },
    ];
    const { store } = createStore(fake);

    await expect(store.listPointRefs()).resolves.toEqual([
      { documentId: "doc-1", chunkId: "c-1", vectorHash: "h-1" },
      { documentId: "doc-1", chunkId: "c-2", vectorHash: "h-2" },
      { documentId: "doc-2", chunkId: "c-3", vectorHash: "h-3" },
    ]);
    expect(callsOf(fake, "scroll")).toEqual([
      {
        method: "scroll",
        collection: "ayaka_test",
        params: { limit: 256, with_payload: true, with_vector: false },
      },
      {
        method: "scroll",
        collection: "ayaka_test",
        params: {
          limit: 256,
          offset: "opaque-page-2",
          with_payload: true,
          with_vector: false,
        },
      },
    ]);
  });

  it("stops listPointRefs pagination on repeated offsets and stops on undefined next offsets", async () => {
    const repeatedFake = new FakeQdrantClient();
    repeatedFake.scrollResults = [
      {
        points: [
          { id: "p1", payload: { document_id: "doc-1", chunk_id: "c-1", vector_hash: "h-1" } },
        ],
        next_page_offset: "same-offset",
      },
      {
        points: [
          { id: "p2", payload: { document_id: "doc-1", chunk_id: "c-2", vector_hash: "h-2" } },
        ],
        next_page_offset: "same-offset",
      },
    ];
    const repeatedStore = createStore(repeatedFake).store;
    await expect(repeatedStore.listPointRefs()).resolves.toEqual([
      { documentId: "doc-1", chunkId: "c-1", vectorHash: "h-1" },
      { documentId: "doc-1", chunkId: "c-2", vectorHash: "h-2" },
    ]);
    expect(callsOf(repeatedFake, "scroll")).toHaveLength(2);

    const cycleFake = new FakeQdrantClient();
    cycleFake.scrollResults = [
      {
        points: [],
        next_page_offset: "a",
      },
      {
        points: [],
        next_page_offset: "b",
      },
      {
        points: [],
        next_page_offset: "a",
      },
    ];
    const cycleStore = createStore(cycleFake).store;
    await expect(cycleStore.listPointRefs()).resolves.toEqual([]);
    expect(callsOf(cycleFake, "scroll")).toHaveLength(3);

    const undefinedFake = new FakeQdrantClient();
    undefinedFake.scrollResults = [{ points: [] }];
    await expect(createStore(undefinedFake).store.listPointRefs()).resolves.toEqual([]);
    expect(callsOf(undefinedFake, "scroll")).toHaveLength(1);
  });

  it("rejects malformed listPointRefs responses and translates scroll failures", async () => {
    const cases: Array<{ name: string; result: QdrantScrollResultLike }> = [
      { name: "missing points", result: {} },
      { name: "non-object payload", result: { points: [{ id: "p1", payload: "bad" }] } },
      { name: "missing payload", result: { points: [{ id: "p1" }] } },
      {
        name: "non-string field",
        result: {
          points: [{ id: "p1", payload: { document_id: 1, chunk_id: "c", vector_hash: "h" } }],
        },
      },
      {
        name: "empty field",
        result: {
          points: [{ id: "p1", payload: { document_id: "doc", chunk_id: "", vector_hash: "h" } }],
        },
      },
    ];
    for (const testCase of cases) {
      const fake = new FakeQdrantClient();
      fake.scrollResults = [testCase.result];
      const { store } = createStore(fake);
      const error = await captureVectorError(() => store.listPointRefs());
      expect(error.code, testCase.name).toBe("operation_failed");
      expect(error.retryable, testCase.name).toBe(false);
      expect(error.message, testCase.name).toContain("listPointRefs");
    }

    const failureFake = new FakeQdrantClient();
    failureFake.failOn.scroll = Object.assign(new Error("scroll down"), { status: 503 });
    const failure = await captureVectorError(() => createStore(failureFake).store.listPointRefs());
    expect(failure.code).toBe("unavailable");
    expect(failure.retryable).toBe(true);
    expect(failure.message).toContain("listPointRefs");
    expect(failure.message).toContain("ayaka_test");
  });
});
