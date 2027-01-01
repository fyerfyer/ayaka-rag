import { describe, expect, it } from "vitest";
import type { QdrantScrollResultLike } from "../../../src/indexing/vectorstores/qdrant/index.js";
import { callsOf, captureVectorError, createStore, FakeQdrantClient } from "./qdrant-helpers.js";

describe("QdrantVectorStore", () => {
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
        params: {
          limit: 256,
          with_payload: ["document_id", "chunk_id", "vector_hash"],
          with_vector: false,
        },
      },
      {
        method: "scroll",
        collection: "ayaka_test",
        params: {
          limit: 256,
          offset: "opaque-page-2",
          with_payload: ["document_id", "chunk_id", "vector_hash"],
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
