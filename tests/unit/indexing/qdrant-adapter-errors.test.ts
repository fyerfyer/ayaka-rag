import { describe, expect, it } from "vitest";
import { captureVectorError, createStore, FakeQdrantClient, makeRecord } from "./qdrant-helpers.js";

describe("QdrantVectorStore", () => {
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
});
