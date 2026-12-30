import { describe, expect, it } from "vitest";
import { RERANK_DEFAULTS, type ResolvedRerankConfig } from "../../src/config/index.js";
import { RerankError } from "../../src/errors.js";
import { RerankClient } from "../../src/retrieval/rerank.js";

interface CapturedRequest {
  url: string;
  method: string;
  headers: Headers;
  body: unknown;
  signal?: AbortSignal;
}

function rerankConfig(overrides: Partial<ResolvedRerankConfig> = {}): ResolvedRerankConfig {
  return {
    endpoint: "http://rerank.test/rerank",
    timeoutMs: 500,
    maxCandidates: RERANK_DEFAULTS.maxCandidates,
    maxTextChars: 4_000,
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

async function captureRerankError(action: () => Promise<unknown>): Promise<RerankError> {
  try {
    await action();
  } catch (error) {
    expect(error).toBeInstanceOf(RerankError);
    return error as RerankError;
  }
  throw new Error("expected RerankError");
}

describe("RerankClient", () => {
  it("returns empty results without HTTP and closes idempotently", async () => {
    const { fetchImpl, calls } = createFetch(async () => jsonResponse([]));
    const client = new RerankClient(rerankConfig(), { fetchImpl });
    await expect(client.rerank("q", [])).resolves.toEqual({ hits: [], attempts: 0 });
    expect(calls).toHaveLength(0);
    await expect(client.close()).resolves.toBeUndefined();
    expect(client.maxCandidates).toBe(64);
    expect(client.maxTextChars).toBe(4000);
  });

  it("sends the TEI request, truncates inputs, applies Bearer auth, and sorts scores deterministically", async () => {
    const { fetchImpl, calls } = createFetch(async (request) => {
      const body = request.body as { texts: string[] };
      return jsonResponse(
        body.texts.map((_, index) => ({
          index,
          score: index === 1 ? 0.9 : 0.5,
          return_text: "ignored",
        })),
      );
    });
    const client = new RerankClient(
      rerankConfig({ maxCandidates: 3, maxTextChars: 4, apiKey: "rk-secret" }),
      { fetchImpl },
    );

    const result = await client.rerank("query text", ["abcdef", "xy", "last", "dropped"]);

    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({
      url: "http://rerank.test/rerank",
      method: "POST",
      body: { query: "query text", texts: ["abcd", "xy", "last"], truncate: true },
    });
    expect(calls[0]?.body).not.toHaveProperty("model");
    expect(calls[0]?.headers.get("content-type")).toBe("application/json");
    expect(calls[0]?.headers.get("authorization")).toBe("Bearer rk-secret");
    expect(result).toEqual({
      attempts: 1,
      hits: [
        { index: 1, score: 0.9 },
        { index: 0, score: 0.5 },
        { index: 2, score: 0.5 },
      ],
    });
  });

  it("includes model in the request body only when configured", async () => {
    const { fetchImpl, calls } = createFetch(async () =>
      jsonResponse([
        { index: 0, score: 0.5 },
        { index: 1, score: 0.8 },
      ]),
    );
    const client = new RerankClient(rerankConfig({ model: "bge-reranker-v2" }), { fetchImpl });
    await expect(client.rerank("q", ["a", "b"])).resolves.toEqual({
      attempts: 1,
      hits: [
        { index: 1, score: 0.8 },
        { index: 0, score: 0.5 },
      ],
    });
    expect(calls[0]?.body).toEqual({
      model: "bge-reranker-v2",
      query: "q",
      texts: ["a", "b"],
      truncate: true,
    });
  });

  it("omits Authorization when no API key and validates strict response shape", async () => {
    const responses: Array<{ status?: number; body: string }> = [
      { body: "not json" },
      { body: "{}" },
      { body: "[]" },
      {
        body: JSON.stringify([
          { index: 0, score: 1 },
          { index: 0, score: 2 },
        ]),
      },
      {
        body: JSON.stringify([
          { index: 2, score: 1 },
          { index: 0, score: 2 },
        ]),
      },
      { body: JSON.stringify([{ index: 0, score: Number.NaN }]) },
      { body: JSON.stringify([{ index: 0, score: "1" }]) },
      { body: JSON.stringify([{ index: 0 }]) },
      { body: JSON.stringify([null]) },
      { body: JSON.stringify([{ index: 1.5, score: 1 }]) },
    ];
    for (const response of responses) {
      const { fetchImpl, calls } = createFetch(
        async () =>
          new Response(response.body, {
            status: response.status ?? 200,
            headers: { "Content-Type": "application/json" },
          }),
      );
      const client = new RerankClient(rerankConfig(), { fetchImpl });
      const error = await captureRerankError(() => client.rerank("q", ["a", "b"]));
      expect(error.code).toBe("invalid_response");
      expect(error.retryable).toBe(false);
      expect(error.attempts).toBe(1);
      expect(calls).toHaveLength(1);
      expect(calls[0]?.headers.get("authorization")).toBeNull();
    }
  });

  it("retries 429 and records attempts", async () => {
    const { fetchImpl, calls } = createFetch(async (_request, callIndex) => {
      if (callIndex === 0) {
        return jsonResponse({ error: "busy" }, 429);
      }
      return jsonResponse([{ index: 0, score: 0.7 }]);
    });
    const client = new RerankClient(rerankConfig(), { fetchImpl });
    const result = await client.rerank("q", ["a"]);
    expect(result).toEqual({ attempts: 2, hits: [{ index: 0, score: 0.7 }] });
    expect(calls).toHaveLength(2);
  });

  it("retries retryable failures up to the bound and throws a sanitized RerankError", async () => {
    const { fetchImpl, calls } = createFetch(
      async () => new Response("upstream error with rk-secret-key", { status: 503 }),
    );
    const client = new RerankClient(rerankConfig({ apiKey: "rk-secret-key" }), { fetchImpl });
    const error = await captureRerankError(() => client.rerank("q", ["a"]));
    expect(error.code).toBe("http_error");
    expect(error.retryable).toBe(true);
    expect(error.status).toBe(503);
    expect(error.attempts).toBe(3);
    expect(error.message).toContain("503");
    expect(error.message).not.toContain("rk-secret-key");
    expect(calls).toHaveLength(3);
  });

  it("redacts endpoint URL and API keys from error bodies", async () => {
    const endpoint = "http://rerank.test/private-endpoint";
    const { fetchImpl } = createFetch(
      async () =>
        new Response(`bad gateway ${endpoint} key=rk-secret-key`, {
          status: 502,
        }),
    );
    const client = new RerankClient(rerankConfig({ endpoint, apiKey: "rk-secret-key" }), {
      fetchImpl,
    });
    const error = await captureRerankError(() => client.rerank("q", ["a"]));
    expect(error.code).toBe("http_error");
    expect(error.message).toContain("502");
    expect(error.message).not.toContain(endpoint);
    expect(error.message).not.toContain("rk-secret-key");
  });

  it("retries 408 responses before throwing a sanitized RerankError", async () => {
    const { fetchImpl, calls } = createFetch(
      async () => new Response("timeout upstream", { status: 408 }),
    );
    const client = new RerankClient(rerankConfig(), { fetchImpl });
    const error = await captureRerankError(() => client.rerank("q", ["a"]));
    expect(error.code).toBe("http_error");
    expect(error.retryable).toBe(true);
    expect(error.status).toBe(408);
    expect(error.attempts).toBe(3);
    expect(calls).toHaveLength(3);
  });

  it("does not retry non-retryable 4xx responses", async () => {
    const { fetchImpl, calls } = createFetch(async () => jsonResponse({ error: "bad" }, 400));
    const client = new RerankClient(rerankConfig(), { fetchImpl });
    const error = await captureRerankError(() => client.rerank("q", ["a"]));
    expect(error.code).toBe("http_error");
    expect(error.retryable).toBe(false);
    expect(error.status).toBe(400);
    expect(error.attempts).toBe(1);
    expect(calls).toHaveLength(1);
  });

  it("classifies timeouts, network errors, and aborts as RerankError", async () => {
    const { fetchImpl: timeoutFetch, calls: timeoutCalls } = createFetch(
      () => new Promise<Response>(() => {}),
    );
    const timeoutClient = new RerankClient(rerankConfig({ timeoutMs: 15 }), {
      fetchImpl: timeoutFetch,
    });
    const timeoutError = await captureRerankError(() => timeoutClient.rerank("q", ["a"]));
    expect(timeoutError.code).toBe("timeout");
    expect(timeoutError.retryable).toBe(true);
    expect(timeoutError.attempts).toBe(3);
    expect(timeoutCalls).toHaveLength(3);

    const { fetchImpl: networkFetch } = createFetch(async () => {
      throw new TypeError("fetch failed");
    });
    const networkClient = new RerankClient(rerankConfig(), { fetchImpl: networkFetch });
    const networkError = await captureRerankError(() => networkClient.rerank("q", ["a"]));
    expect(networkError.code).toBe("network_error");
    expect(networkError.retryable).toBe(true);
    expect(networkError.attempts).toBe(3);

    const controller = new AbortController();
    controller.abort("stop");
    const { fetchImpl: abortFetch, calls: abortCalls } = createFetch(async () => jsonResponse([]));
    const abortClient = new RerankClient(rerankConfig(), { fetchImpl: abortFetch });
    const abortError = await captureRerankError(() =>
      abortClient.rerank("q", ["a"], { signal: controller.signal }),
    );
    expect(abortError.code).toBe("aborted");
    expect(abortError.retryable).toBe(false);
    expect(abortError.attempts).toBe(1);
    expect(abortCalls).toHaveLength(0);
  });
});
