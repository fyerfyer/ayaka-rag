import { describe, expect, it } from "vitest";
import {
  type QdrantCollectionInfoLike,
  QdrantVectorStore,
} from "../../../src/indexing/vectorstores/qdrant/index.js";
import {
  callsOf,
  captureVectorError,
  createStore,
  FakeQdrantClient,
  makeRecord,
} from "./qdrant-helpers.js";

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
      { wait: true, field_name: "document_id", field_schema: "keyword" },
      { wait: true, field_name: "chunk_type", field_schema: "keyword" },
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

  it("upserts deterministic points with minimal snake_case payloads and wait options", async () => {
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
      },
    });
    expect(points[0]?.payload).not.toHaveProperty("chunkId");
    expect(points[0]?.payload).not.toHaveProperty("documentId");
    for (const omitted of [
      "chunk_index",
      "section_path",
      "block_ids",
      "table_id",
      "row_index",
      "cell_ids",
      "header_path",
      "unit",
    ]) {
      expect(points[0]?.payload).not.toHaveProperty(omitted);
      expect(points[1]?.payload).not.toHaveProperty(omitted);
    }

    await store.upsert([first], { wait: false });
    await store.upsert([first], { wait: true });
    await store.upsert([], { wait: false });
    const waitCalls = callsOf(fake, "upsert");
    expect(waitCalls.map((call) => call.params.wait)).toEqual([true, false, true]);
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
      with_payload: ["chunk_id", "vector_hash"],
      with_vector: false,
    });
  });

  it("reads legacy full payload points and collections with extra indexes", async () => {
    const fake = new FakeQdrantClient();
    fake.existsResult = { exists: true };
    fake.collectionInfo = {
      points_count: 2,
      config: { params: { vectors: { size: 4, distance: "Cosine" } } },
    };
    fake.queryResult = {
      points: [
        {
          score: 0.75,
          payload: {
            chunk_id: "legacy-c1",
            document_id: "legacy-d1",
            vector_hash: "legacy-h1",
            chunk_type: "text",
            pages: [1],
            chunk_index: 0,
            section_path: ["Legacy"],
            block_ids: ["b1"],
            table_id: null,
            row_index: null,
            cell_ids: [],
            header_path: [],
            unit: "",
          },
        },
      ],
    };
    fake.scrollResults = [
      {
        points: [
          {
            id: "p1",
            payload: {
              document_id: "legacy-d1",
              chunk_id: "legacy-c1",
              vector_hash: "legacy-h1",
              chunk_type: "text",
              pages: [1],
              table_id: "legacy-table",
            },
          },
        ],
      },
    ];
    const { store } = createStore(fake);

    await store.ensureCollection({ name: "ayaka_test", dimension: 4, distance: "cosine" });
    expect(callsOf(fake, "createPayloadIndex")).toHaveLength(0);
    await expect(store.search({ vector: [1, 0, 0, 0], topK: 1 })).resolves.toEqual([
      { chunkId: "legacy-c1", vectorHash: "legacy-h1", score: 0.75 },
    ]);
    expect(callsOf(fake, "query")[0]?.params.with_payload).toEqual(["chunk_id", "vector_hash"]);
    await expect(store.listPointRefs()).resolves.toEqual([
      { documentId: "legacy-d1", chunkId: "legacy-c1", vectorHash: "legacy-h1" },
    ]);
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
});
