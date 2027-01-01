import { describe, expect, it } from "vitest";
import type { ResolvedEmbeddingConfig } from "../../src/config/index.js";
import { EmbeddingError } from "../../src/errors.js";
import { EmbeddingClient } from "../../src/indexing/embeddings.js";

interface CapturedRequest {
  url: string;
  method: string;
  headers: Headers;
  body: unknown;
  signal?: AbortSignal;
}

function embeddingConfig(
  overrides: Partial<ResolvedEmbeddingConfig> = {},
): ResolvedEmbeddingConfig {
  return {
    endpoint: "http://embed.test/v1/embeddings",
    model: "fake-model",
    batchSize: 8,
    timeoutMs: 5_000,
    normalize: true,
    maxInputChars: 12_000,
    queryPrefix: "",
    documentPrefix: "",
    ...overrides,
  };
}

function createFetch(
  handler: (request: CapturedRequest, callIndex: number) => Response | Promise<Response>,
): { fetchImpl: typeof fetch; calls: CapturedRequest[] } {
  const calls: CapturedRequest[] = [];
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url =
      typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const rawBody = typeof init?.body === "string" ? init.body : "";
    const request: CapturedRequest = {
      url,
      method: init?.method ?? "GET",
      headers: new Headers(init?.headers),
      body: rawBody.length > 0 ? JSON.parse(rawBody) : undefined,
      signal: init?.signal ?? undefined,
    };
    calls.push(request);
    return await handler(request, calls.length - 1);
  }) as typeof fetch;
  return { fetchImpl, calls };
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function fastRetry() {
  return { minTimeout: 0, maxTimeout: 0 };
}

async function captureError(action: () => Promise<unknown>): Promise<EmbeddingError> {
  try {
    await action();
  } catch (error) {
    expect(error).toBeInstanceOf(EmbeddingError);
    return error as EmbeddingError;
  }
  throw new Error("expected action to reject");
}

describe("EmbeddingClient", () => {
  it("returns [] for empty input and exposes model and close", async () => {
    const { fetchImpl, calls } = createFetch(async () => jsonResponse({ data: [] }));
    const client = new EmbeddingClient(embeddingConfig(), { fetchImpl });
    expect(client.model).toBe("fake-model");
    await expect(client.embed([])).resolves.toEqual([]);
    expect(calls).toHaveLength(0);
    await expect(client.close()).resolves.toBeUndefined();
  });

  it("batches, truncates input, sends auth header and flattens results in order", async () => {
    const { fetchImpl, calls } = createFetch(async (request) => {
      const input = (request.body as { input: string[] }).input;
      return jsonResponse({
        data: input.map((text, index) => ({ index, embedding: [text.length, index + 1] })),
      });
    });
    const client = new EmbeddingClient(
      embeddingConfig({
        batchSize: 2,
        maxInputChars: 5,
        apiKey: "sk-test-key",
        normalize: false,
      }),
      { fetchImpl },
    );

    const vectors = await client.embed(["abcdef", "abc", "xy", "zzzzzz"]);

    expect(vectors).toEqual([
      [5, 1],
      [3, 2],
      [2, 1],
      [5, 2],
    ]);
    expect(calls).toHaveLength(2);
    expect(calls[0]).toMatchObject({
      url: "http://embed.test/v1/embeddings",
      method: "POST",
      body: { model: "fake-model", input: ["abcde", "abc"] },
    });
    expect(calls[1]?.body).toEqual({ model: "fake-model", input: ["xy", "zzzzz"] });
    expect(calls[0]?.headers.get("content-type")).toBe("application/json");
    expect(calls[0]?.headers.get("authorization")).toBe("Bearer sk-test-key");
  });

  it("applies query/document prefixes after truncating the original text and keeps embed document semantics", async () => {
    const { fetchImpl, calls } = createFetch(async (request) => {
      const input = (request.body as { input: string[] }).input;
      return jsonResponse({
        data: input.map((text, index) => ({ index, embedding: [text.length, index + 1] })),
      });
    });
    const client = new EmbeddingClient(
      embeddingConfig({
        batchSize: 2,
        maxInputChars: 5,
        normalize: false,
        queryPrefix: "query: ",
        documentPrefix: "passage: ",
      }),
      { fetchImpl },
    );

    await expect(client.embedQuery("abcdef")).resolves.toEqual([12, 1]);
    expect(calls[0]?.body).toEqual({ model: "fake-model", input: ["query: abcde"] });

    await expect(client.embedDocuments(["abcdef", "xy", "zzzzzz"])).resolves.toEqual([
      [14, 1],
      [11, 2],
      [14, 1],
    ]);
    expect(calls[1]?.body).toEqual({
      model: "fake-model",
      input: ["passage: abcde", "passage: xy"],
    });
    expect(calls[2]?.body).toEqual({ model: "fake-model", input: ["passage: zzzzz"] });

    const viaEmbedCallsBefore = calls.length;
    await expect(client.embed(["abcdef"])).resolves.toEqual([[14, 1]]);
    expect(calls).toHaveLength(viaEmbedCallsBefore + 1);
    expect(calls.at(-1)?.body).toEqual({ model: "fake-model", input: ["passage: abcde"] });
  });

  it("omits Authorization when no API key is configured", async () => {
    const { fetchImpl, calls } = createFetch(async () =>
      jsonResponse({ data: [{ embedding: [1, 0] }] }),
    );
    const client = new EmbeddingClient(embeddingConfig({ normalize: false }), { fetchImpl });
    await expect(client.embed(["hello"])).resolves.toEqual([[1, 0]]);
    expect(calls[0]?.headers.has("authorization")).toBe(false);
  });

  it("sorts OpenAI data entries by unique explicit index and defaults a single missing index to zero", async () => {
    const { fetchImpl } = createFetch(async () =>
      jsonResponse({
        data: [
          { index: 1, embedding: [2, 2] },
          { index: 0, embedding: [1, 1] },
        ],
      }),
    );
    const client = new EmbeddingClient(embeddingConfig({ normalize: false }), { fetchImpl });
    await expect(client.embed(["first", "second"])).resolves.toEqual([
      [1, 1],
      [2, 2],
    ]);

    const single = createFetch(async () => jsonResponse({ data: [{ embedding: [3, 4] }] }));
    const singleClient = new EmbeddingClient(embeddingConfig({ normalize: false }), {
      fetchImpl: single.fetchImpl,
    });
    await expect(singleClient.embed(["only"])).resolves.toEqual([[3, 4]]);
  });

  it("L2-normalizes rows and keeps zero vectors unchanged", async () => {
    const { fetchImpl } = createFetch(async () =>
      jsonResponse({
        data: [
          { index: 0, embedding: [3, 4] },
          { index: 1, embedding: [0, 0] },
        ],
      }),
    );
    const client = new EmbeddingClient(embeddingConfig({ normalize: true, batchSize: 2 }), {
      fetchImpl,
    });
    const vectors = await client.embed(["a", "b"]);
    expect(vectors).toHaveLength(2);
    expect(vectors[0]?.[0]).toBeCloseTo(0.6);
    expect(vectors[0]?.[1]).toBeCloseTo(0.8);
    expect(vectors[1]).toEqual([0, 0]);
  });

  it("does not normalize when normalize=false", async () => {
    const { fetchImpl } = createFetch(async () =>
      jsonResponse({ data: [{ index: 0, embedding: [3, 4] }] }),
    );
    const client = new EmbeddingClient(embeddingConfig({ normalize: false }), { fetchImpl });
    await expect(client.embed(["a"])).resolves.toEqual([[3, 4]]);
  });

  it("rejects invalid response shapes, counts, values and dimensions without retrying", async () => {
    const cases: Array<{ body: string; batch: string[]; code: string }> = [
      { body: "not json", batch: ["a"], code: "invalid_response" },
      { body: JSON.stringify({ embeddings: [] }), batch: ["a"], code: "invalid_response" },
      {
        body: JSON.stringify({ data: [{ index: 0, embedding: [1] }] }),
        batch: ["a", "b"],
        code: "invalid_response",
      },
      {
        body: JSON.stringify({ data: [{ index: 0 }] }),
        batch: ["a"],
        code: "invalid_response",
      },
      {
        body: JSON.stringify({ data: [{ index: 0, embedding: [] }] }),
        batch: ["a"],
        code: "invalid_response",
      },
      {
        body: JSON.stringify({ data: [{ index: 0, embedding: [1, null] }] }),
        batch: ["a"],
        code: "invalid_response",
      },
      {
        body: JSON.stringify({ data: [{ index: "zero", embedding: [1] }] }),
        batch: ["a"],
        code: "invalid_response",
      },
      {
        body: JSON.stringify({
          data: [
            { index: 0, embedding: [1] },
            { index: 0, embedding: [2] },
          ],
        }),
        batch: ["a", "b"],
        code: "invalid_response",
      },
      {
        body: JSON.stringify({
          data: [
            { index: -1, embedding: [1] },
            { index: 1, embedding: [2] },
          ],
        }),
        batch: ["a", "b"],
        code: "invalid_response",
      },
      {
        body: JSON.stringify({
          data: [
            { index: 0, embedding: [1] },
            { index: 2, embedding: [2] },
          ],
        }),
        batch: ["a", "b"],
        code: "invalid_response",
      },
      {
        body: JSON.stringify({
          data: [
            { index: 0, embedding: [1] },
            { index: 1.5, embedding: [2] },
          ],
        }),
        batch: ["a", "b"],
        code: "invalid_response",
      },
      {
        body: JSON.stringify({
          data: [{ index: 0, embedding: [1] }, { embedding: [2] }],
        }),
        batch: ["a", "b"],
        code: "invalid_response",
      },
      {
        body: JSON.stringify({
          data: [
            { index: 0, embedding: [1, 2] },
            { index: 1, embedding: [1, 2, 3] },
          ],
        }),
        batch: ["a", "b"],
        code: "dimension_mismatch",
      },
    ];

    for (const testCase of cases) {
      const { fetchImpl, calls } = createFetch(async () => new Response(testCase.body));
      const client = new EmbeddingClient(embeddingConfig({ batchSize: 2 }), {
        fetchImpl,
        retry: fastRetry(),
      });
      const error = await captureError(() => client.embed(testCase.batch));
      expect(error.code, testCase.body).toBe(testCase.code);
      expect(error.retryable, testCase.body).toBe(false);
      expect(calls, testCase.body).toHaveLength(1);
    }
  });

  it("retries 429, 5xx and network errors and succeeds", async () => {
    const { fetchImpl, calls } = createFetch(async (_request, index) => {
      if (index === 0) return new Response("rate limited", { status: 429 });
      if (index === 1) throw new TypeError("fetch failed");
      if (index === 2) return new Response("unavailable", { status: 503 });
      return jsonResponse({ data: [{ index: 0, embedding: [1, 2] }] });
    });
    const client = new EmbeddingClient(embeddingConfig({ normalize: false }), {
      fetchImpl,
      retry: fastRetry(),
    });
    await expect(client.embed(["hello"])).resolves.toEqual([[1, 2]]);
    expect(calls).toHaveLength(4);
  });

  it("retries timeouts and succeeds when a later attempt responds", async () => {
    const { fetchImpl, calls } = createFetch(async (_request, index) => {
      if (index === 0) return await new Promise<Response>(() => {});
      return jsonResponse({ data: [{ index: 0, embedding: [2, 0] }] });
    });
    const client = new EmbeddingClient(embeddingConfig({ timeoutMs: 5 }), {
      fetchImpl,
      retry: fastRetry(),
    });
    await expect(client.embed(["hello"])).resolves.toEqual([[1, 0]]);
    expect(calls).toHaveLength(2);
  });

  it("exhausts retries for 5xx, redacts the API key and truncates the body", async () => {
    const apiKey = "sk-secret-key";
    const longBody = `Authorization: Bearer ${apiKey} ${"x".repeat(2_000)}`;
    const { fetchImpl, calls } = createFetch(async () => new Response(longBody, { status: 500 }));
    const client = new EmbeddingClient(embeddingConfig({ apiKey }), {
      fetchImpl,
      retry: fastRetry(),
    });
    const error = await captureError(() => client.embed(["hello"]));
    expect(error.code).toBe("http_error");
    expect(error.retryable).toBe(true);
    expect(error.status).toBe(500);
    expect(calls).toHaveLength(5);
    expect(error.message).toContain("500");
    expect(error.message).toContain("attempt 5");
    expect(error.message).not.toContain(apiKey);
    expect(error.message).not.toContain("x".repeat(600));
    expect(error.message).toContain("x".repeat(50));
  });

  it("exhausts retries for network errors and preserves the cause", async () => {
    const networkError = new Error("network down");
    const { fetchImpl, calls } = createFetch(async () => {
      throw networkError;
    });
    const client = new EmbeddingClient(embeddingConfig(), { fetchImpl, retry: fastRetry() });
    const error = await captureError(() => client.embed(["hello"]));
    expect(error.code).toBe("network_error");
    expect(error.retryable).toBe(true);
    expect(error.status).toBeUndefined();
    expect(error.cause).toBe(networkError);
    expect(error.message).toContain("attempt 5");
    expect(calls).toHaveLength(5);
  });

  it("exhausts retries for request timeouts", async () => {
    const { fetchImpl, calls } = createFetch(async () => await new Promise<Response>(() => {}));
    const client = new EmbeddingClient(embeddingConfig({ timeoutMs: 5 }), {
      fetchImpl,
      retry: fastRetry(),
    });
    const error = await captureError(() => client.embed(["hello"]));
    expect(error.code).toBe("timeout");
    expect(error.retryable).toBe(true);
    expect(error.message).toContain("attempt 5");
    expect(calls).toHaveLength(5);
  });

  it("fails immediately on non-429 4xx without leaking secrets", async () => {
    const apiKey = "sk-secret-key";
    const body = `Authorization: Bearer ${apiKey} ${"e".repeat(1_000)}`;
    const { fetchImpl, calls } = createFetch(async () => new Response(body, { status: 400 }));
    const client = new EmbeddingClient(embeddingConfig({ apiKey }), {
      fetchImpl,
      retry: fastRetry(),
    });
    const error = await captureError(() => client.embed(["hello"]));
    expect(error.code).toBe("http_error");
    expect(error.retryable).toBe(false);
    expect(error.status).toBe(400);
    expect(calls).toHaveLength(1);
    expect(error.message).toContain("400");
    expect(error.message).toContain("attempt 1");
    expect(error.message).not.toContain(apiKey);
    expect(error.message).not.toContain("e".repeat(600));
  });

  it("redacts endpoint credentials, query tokens and API keys from errors", async () => {
    const endpoint = "https://user:secret-pass@embed.test/v1/embeddings?token=endpoint-token";
    const apiKey = "sk-secret-key";
    const http = createFetch(
      async () =>
        new Response(`failed ${endpoint} token=endpoint-token key=${apiKey}`, { status: 500 }),
    );
    const httpClient = new EmbeddingClient(embeddingConfig({ endpoint, apiKey }), {
      fetchImpl: http.fetchImpl,
      retry: fastRetry(),
    });
    const httpError = await captureError(() => httpClient.embed(["hello"]));
    for (const leaked of [endpoint, "secret-pass", "endpoint-token", apiKey]) {
      expect(httpError.message).not.toContain(leaked);
    }

    const network = createFetch(async () => {
      throw new TypeError(`connect failed to ${endpoint} with ${apiKey}`);
    });
    const networkClient = new EmbeddingClient(embeddingConfig({ endpoint, apiKey }), {
      fetchImpl: network.fetchImpl,
      retry: fastRetry(),
    });
    const networkError = await captureError(() => networkClient.embed(["hello"]));
    for (const leaked of [endpoint, "secret-pass", "endpoint-token", apiKey]) {
      expect(networkError.message).not.toContain(leaked);
    }

    const invalid = createFetch(
      async () => new Response(`not json ${endpoint} ${apiKey}`, { status: 200 }),
    );
    const invalidClient = new EmbeddingClient(embeddingConfig({ endpoint, apiKey }), {
      fetchImpl: invalid.fetchImpl,
      retry: fastRetry(),
    });
    const invalidError = await captureError(() => invalidClient.embed(["hello"]));
    expect(invalidError.code).toBe("invalid_response");
    for (const leaked of [endpoint, "secret-pass", "endpoint-token", apiKey]) {
      expect(invalidError.message).not.toContain(leaked);
    }

    const timeout = createFetch(async () => await new Promise<Response>(() => {}));
    const timeoutClient = new EmbeddingClient(embeddingConfig({ endpoint, apiKey, timeoutMs: 5 }), {
      fetchImpl: timeout.fetchImpl,
      retry: fastRetry(),
    });
    const timeoutError = await captureError(() => timeoutClient.embed(["hello"]));
    expect(timeoutError.code).toBe("timeout");
    for (const leaked of [endpoint, "secret-pass", "endpoint-token", apiKey]) {
      expect(timeoutError.message).not.toContain(leaked);
    }

    const controller = new AbortController();
    const abort = createFetch(async () => {
      queueMicrotask(() => controller.abort());
      return await new Promise<Response>(() => {});
    });
    const abortClient = new EmbeddingClient(embeddingConfig({ endpoint, apiKey }), {
      fetchImpl: abort.fetchImpl,
      retry: fastRetry(),
    });
    const abortError = await captureError(() =>
      abortClient.embed(["hello"], { signal: controller.signal }),
    );
    expect(abortError.code).toBe("aborted");
    for (const leaked of [endpoint, "secret-pass", "endpoint-token", apiKey]) {
      expect(abortError.message).not.toContain(leaked);
    }
  });

  it("does not retry or call fetch when already aborted", async () => {
    const { fetchImpl, calls } = createFetch(async () =>
      jsonResponse({ data: [{ embedding: [1] }] }),
    );
    const client = new EmbeddingClient(embeddingConfig(), { fetchImpl, retry: fastRetry() });
    const controller = new AbortController();
    controller.abort();
    const error = await captureError(() => client.embed(["hello"], { signal: controller.signal }));
    expect(error.code).toBe("aborted");
    expect(error.retryable).toBe(false);
    expect(calls).toHaveLength(0);
  });

  it("aborts an in-flight request without retrying", async () => {
    const controller = new AbortController();
    const { fetchImpl, calls } = createFetch(async () => {
      queueMicrotask(() => controller.abort());
      return await new Promise<Response>(() => {});
    });
    const client = new EmbeddingClient(embeddingConfig({ timeoutMs: 5_000 }), {
      fetchImpl,
      retry: fastRetry(),
    });
    const error = await captureError(() => client.embed(["hello"], { signal: controller.signal }));
    expect(error.code).toBe("aborted");
    expect(error.retryable).toBe(false);
    expect(calls).toHaveLength(1);
  });
});
