import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { inspect } from "node:util";
import { describe, expect, it } from "vitest";
import type { Parser, VectorStore } from "../../src/adapters.js";
import { resolveConfig } from "../../src/config/index.js";
import type { RagConfig, RagDependencies } from "../../src/contracts/config.js";
import { ConfigError } from "../../src/errors.js";

function baseConfig(): RagConfig {
  return {
    dataDir: "/tmp/ayaka-test",
    embedding: { endpoint: "http://embed.test/v1/embeddings", model: "fake-model" },
    mineru: { baseUrl: "http://mineru.test" },
    qdrant: { url: "http://qdrant.test" },
  };
}

function fakeParser(): Parser {
  return {
    name: "fake-parser",
    supports: () => true,
    fingerprint: async () => "fp",
    parse: async () => {
      throw new Error("not called");
    },
    close: async () => {},
  };
}

function fakeVectorStore(): VectorStore {
  return {
    name: "fake-vector",
    collection: null,
    ensureCollection: async () => {},
    upsert: async () => {},
    search: async () => [],
    delete: async () => {},
    count: async () => 0,
    close: async () => {},
  };
}

describe("resolveConfig", () => {
  it("applies defaults and strips trailing slashes", () => {
    const resolved = resolveConfig(baseConfig(), {});
    expect(resolved.language).toBe("en");
    expect(resolved.embedding).toMatchObject({
      endpoint: "http://embed.test/v1/embeddings",
      model: "fake-model",
      batchSize: 8,
      timeoutMs: 120_000,
      normalize: true,
      maxInputChars: 12_000,
      queryPrefix: "",
      documentPrefix: "",
    });
    expect(resolved.mineru).toMatchObject({
      baseUrl: "http://mineru.test",
      tier: "standard",
      ocrMode: "auto",
      pollIntervalMs: 2_000,
      timeoutMs: 1_800_000,
      requestTimeoutMs: 120_000,
    });
    expect(resolved.qdrant).toMatchObject({
      url: "http://qdrant.test",
      collection: "ayaka_chunks",
      timeoutMs: 30_000,
    });
    expect(resolved.rerank).toBeNull();
    expect(resolved.retrieval).toEqual({ topK: 10, maxContextChars: 14_000, rerank: false });
    expect(resolved.ingest).toEqual({ parseConcurrency: 2, upsertBatchSize: 256 });
  });

  it("resolves embedding query/document prefixes verbatim with empty defaults", () => {
    const resolved = resolveConfig(
      {
        ...baseConfig(),
        embedding: {
          endpoint: "http://embed.test/v1/embeddings",
          model: "fake-model",
          queryPrefix: "query: ",
          documentPrefix: " passage: ",
        },
      },
      {},
    );
    expect(resolved.embedding.queryPrefix).toBe("query: ");
    expect(resolved.embedding.documentPrefix).toBe(" passage: ");
    expect(
      resolveConfig(
        {
          ...baseConfig(),
          embedding: {
            endpoint: "http://embed.test/v1/embeddings",
            model: "fake-model",
            queryPrefix: "",
            documentPrefix: "",
          },
        },
        {},
      ).embedding,
    ).toMatchObject({ queryPrefix: "", documentPrefix: "" });
    for (const invalid of [
      { queryPrefix: 1 },
      { documentPrefix: null },
      { queryPrefix: ["q"] },
      { documentPrefix: {} },
    ]) {
      expect(() =>
        resolveConfig(
          {
            ...baseConfig(),
            embedding: {
              endpoint: "http://embed.test/v1/embeddings",
              model: "fake-model",
              ...invalid,
            },
          } as unknown as RagConfig,
          {},
        ),
      ).toThrow(ConfigError);
    }
  });

  it("fails fast when embedding is missing or empty", () => {
    const missing = { ...baseConfig(), embedding: undefined } as unknown as RagConfig;
    expect(() => resolveConfig(missing, {})).toThrow(ConfigError);
    try {
      resolveConfig(missing, {});
    } catch (error) {
      expect((error as ConfigError).code).toBe("missing_embedding");
      expect((error as ConfigError).message).toContain("embedding");
    }
    expect(() =>
      resolveConfig({ ...baseConfig(), embedding: { endpoint: " ", model: "m" } }, {}),
    ).toThrow(ConfigError);
    expect(() =>
      resolveConfig(
        { ...baseConfig(), embedding: { endpoint: "http://x/v1/embeddings", model: "" } },
        {},
      ),
    ).toThrow(ConfigError);
  });

  it("requires a valid http(s) embedding endpoint and rejects old baseUrl/path fields", () => {
    for (const endpoint of [
      "not a url",
      "ftp://embed.test/v1/embeddings",
      "file:///tmp/embeddings",
    ]) {
      try {
        resolveConfig({ ...baseConfig(), embedding: { endpoint, model: "fake-model" } }, {});
        throw new Error("expected ConfigError");
      } catch (error) {
        expect(error).toBeInstanceOf(ConfigError);
        expect((error as ConfigError).code).toBe("invalid_config");
        expect((error as ConfigError).message).toContain("embedding.endpoint");
      }
    }
    for (const oldEmbedding of [
      { baseUrl: "http://embed.test", model: "fake-model" },
      { baseUrl: "http://embed.test", path: "/v1/embeddings", model: "fake-model" },
    ]) {
      expect(() =>
        resolveConfig({ ...baseConfig(), embedding: oldEmbedding } as unknown as RagConfig, {}),
      ).toThrow(ConfigError);
    }
  });

  it("does not echo credential-bearing endpoint values in endpoint validation errors", () => {
    const rawEndpoint = "http://user:secret-pass@bad host/v1/embeddings?token=secret-token";
    try {
      resolveConfig(
        { ...baseConfig(), embedding: { endpoint: rawEndpoint, model: "fake-model" } },
        {},
      );
      throw new Error("expected ConfigError");
    } catch (error) {
      expect(error).toBeInstanceOf(ConfigError);
      const message = (error as ConfigError).message;
      expect(message).toContain("embedding.endpoint");
      expect(message).not.toContain("user:secret-pass");
      expect(message).not.toContain("secret-pass");
      expect(message).not.toContain("secret-token");
      const inspected = inspect(error, { depth: 10 });
      expect(inspected).not.toContain("user:secret-pass");
      expect(inspected).not.toContain("secret-pass");
      expect(inspected).not.toContain("secret-token");
    }
    for (const invalid of [
      "ftp://user:secret-pass@embed.test/v1/embeddings?token=secret-token",
      "file:///tmp/secret-token",
    ]) {
      try {
        resolveConfig({ ...baseConfig(), embedding: { endpoint: invalid, model: "m" } }, {});
        throw new Error("expected ConfigError");
      } catch (error) {
        expect(error).toBeInstanceOf(ConfigError);
        const message = (error as ConfigError).message;
        expect(message).not.toContain("secret-pass");
        expect(message).not.toContain("secret-token");
      }
    }
  });

  it("rejects unknown top-level keys including queue, redis and ingest.worker", () => {
    expect(() => resolveConfig({ ...baseConfig(), dataDir: "" }, {})).toThrow(ConfigError);
    expect(() =>
      resolveConfig({ ...baseConfig(), preset: "hybrid" } as unknown as RagConfig, {}),
    ).toThrow(ConfigError);
    for (const key of ["parser", "vectorStore"]) {
      expect(() =>
        resolveConfig({ ...baseConfig(), [key]: {} } as unknown as RagConfig, {}),
      ).toThrow(ConfigError);
    }
    const invalidConfigs = [
      { ...baseConfig(), queue: {} },
      { ...baseConfig(), queue: { attempts: 1 } },
      { ...baseConfig(), redis: { url: "redis://127.0.0.1:6379" } },
      { ...baseConfig(), ingest: { parseConcurrency: 2, worker: "auto" } },
    ];
    for (const invalid of invalidConfigs) {
      try {
        resolveConfig(invalid as unknown as RagConfig, {});
        throw new Error("expected ConfigError");
      } catch (error) {
        expect(error).toBeInstanceOf(ConfigError);
        expect((error as ConfigError).code).toBe("invalid_config");
      }
    }
    const validIngest = resolveConfig(
      { ...baseConfig(), ingest: { parseConcurrency: 3, upsertBatchSize: 64 } },
      {},
    );
    expect(validIngest.ingest).toEqual({ parseConcurrency: 3, upsertBatchSize: 64 });
  });

  it("rejects non-object deps with ConfigError", () => {
    for (const deps of [null, "deps", 42, []]) {
      try {
        resolveConfig(baseConfig(), {}, deps as unknown as RagDependencies);
        throw new Error("expected ConfigError");
      } catch (error) {
        expect(error).toBeInstanceOf(ConfigError);
        expect((error as ConfigError).code).toBe("invalid_config");
        expect((error as ConfigError).message).toContain("deps");
      }
    }
  });

  it("accepts injected adapters via deps and requires mineru/qdrant only for default adapters", () => {
    const parser = fakeParser();
    const vectorStore = fakeVectorStore();
    const resolved = resolveConfig(
      {
        dataDir: "/tmp/ayaka-test",
        embedding: { endpoint: "http://embed.test/v1/embeddings", model: "fake" },
      },
      {},
      { parser, vectorStore },
    );
    expect(resolved.parser).toBe(parser);
    expect(resolved.vectorStore).toBe(vectorStore);
    expect(resolved.mineru).toBeNull();
    expect(resolved.qdrant).toBeNull();

    expect(() =>
      resolveConfig(
        {
          dataDir: "/tmp/ayaka-test",
          embedding: { endpoint: "http://embed.test/v1/embeddings", model: "fake" },
        },
        {},
      ),
    ).toThrow(ConfigError);

    expect(() =>
      resolveConfig(
        {
          dataDir: "/tmp/ayaka-test",
          embedding: { endpoint: "http://embed.test/v1/embeddings", model: "fake" },
          mineru: { baseUrl: "http://mineru.test" },
        },
        {},
        { parser },
      ),
    ).toThrow(/mutually exclusive/);

    expect(() =>
      resolveConfig(
        {
          dataDir: "/tmp/ayaka-test",
          embedding: { endpoint: "http://embed.test/v1/embeddings", model: "fake" },
          mineru: { baseUrl: "http://mineru.test" },
          qdrant: { url: "http://qdrant.test" },
        },
        {},
        { vectorStore },
      ),
    ).toThrow(/mutually exclusive/);

    expect(() =>
      resolveConfig(
        {
          dataDir: "/tmp/ayaka-test",
          embedding: { endpoint: "http://embed.test/v1/embeddings", model: "fake" },
        },
        {},
        { parser: { name: "broken" } as unknown as Parser },
      ),
    ).toThrow(ConfigError);
  });

  it("resolves secrets from env and rejects missing/ambiguous secrets", () => {
    const withEnv = baseConfig();
    withEnv.embedding.apiKeyEnv = "AYAKA_TEST_KEY";
    expect(resolveConfig(withEnv, { AYAKA_TEST_KEY: "secret" }).embedding.apiKey).toBe("secret");
    expect(() => resolveConfig(withEnv, {})).toThrow(/AYAKA_TEST_KEY/);

    const both = baseConfig();
    both.embedding.apiKey = "direct";
    both.embedding.apiKeyEnv = "AYAKA_TEST_KEY";
    expect(() => resolveConfig(both, { AYAKA_TEST_KEY: "secret" })).toThrow(ConfigError);
  });

  it("resolves rerank config, defaults, secret resolution, and retrieval.rerank gating", () => {
    const resolved = resolveConfig(
      { ...baseConfig(), rerank: { endpoint: "http://rerank.test/rerank" } },
      {},
    );
    expect(resolved.rerank).toEqual({
      endpoint: "http://rerank.test/rerank",
      timeoutMs: 5000,
      maxCandidates: 64,
      maxTextChars: 4000,
    });
    expect(resolved.rerank).not.toHaveProperty("model");
    expect(resolved.retrieval.rerank).toBe(true);

    for (const boundary of [1, 100]) {
      const resolvedBoundary = resolveConfig(
        {
          ...baseConfig(),
          rerank: { endpoint: "http://rerank.test/rerank", maxCandidates: boundary },
        },
        {},
      );
      expect(resolvedBoundary.rerank?.maxCandidates).toBe(boundary);
    }

    const explicit = resolveConfig(
      {
        ...baseConfig(),
        rerank: {
          endpoint: "https://rerank.test/rerank",
          apiKey: "k",
          model: "  rerank-model  ",
          timeoutMs: 100,
          maxCandidates: 5,
          maxTextChars: 50,
        },
        retrieval: { topK: 3, maxContextChars: 100, rerank: false },
      },
      {},
    );
    expect(explicit.rerank).toMatchObject({
      endpoint: "https://rerank.test/rerank",
      apiKey: "k",
      model: "rerank-model",
      timeoutMs: 100,
      maxCandidates: 5,
      maxTextChars: 50,
    });
    expect(explicit.retrieval).toEqual({ topK: 3, maxContextChars: 100, rerank: false });

    const withEnv = resolveConfig(
      {
        ...baseConfig(),
        rerank: { endpoint: "http://rerank.test/rerank", apiKeyEnv: "AYAKA_RERANK_KEY" },
      },
      { AYAKA_RERANK_KEY: "env-key" },
    );
    expect(withEnv.rerank?.apiKey).toBe("env-key");

    for (const endpoint of ["not a url", "ftp://rerank.test/rerank", "file:///tmp/rerank"]) {
      expect(() => resolveConfig({ ...baseConfig(), rerank: { endpoint } }, {})).toThrow(
        ConfigError,
      );
    }
    for (const rerank of [
      { endpoint: "http://rerank.test/rerank", apiKey: "a", apiKeyEnv: "AYAKA_RERANK_KEY" },
      { endpoint: "http://rerank.test/rerank", model: "" },
      { endpoint: "http://rerank.test/rerank", model: "   " },
      { endpoint: "http://rerank.test/rerank", model: 1 },
      { endpoint: "http://rerank.test/rerank", model: null },
      { endpoint: "http://rerank.test/rerank", timeoutMs: 0 },
      { endpoint: "http://rerank.test/rerank", maxCandidates: 0 },
      { endpoint: "http://rerank.test/rerank", maxCandidates: 1.5 },
      { endpoint: "http://rerank.test/rerank", maxCandidates: 101 },
      { endpoint: "http://rerank.test/rerank", maxTextChars: 0 },
      { endpoint: "http://rerank.test/rerank", unknown: true },
    ]) {
      expect(() =>
        resolveConfig({ ...baseConfig(), rerank } as unknown as RagConfig, {
          AYAKA_RERANK_KEY: "env",
        }),
      ).toThrow(ConfigError);
    }
    try {
      resolveConfig(
        {
          ...baseConfig(),
          rerank: { endpoint: "http://rerank.test/rerank", apiKeyEnv: "AYAKA_RERANK_KEY" },
        },
        {},
      );
      throw new Error("expected ConfigError");
    } catch (error) {
      expect(error).toBeInstanceOf(ConfigError);
      expect((error as ConfigError).code).toBe("missing_secret");
    }
    try {
      resolveConfig({ ...baseConfig(), retrieval: { rerank: true } }, {});
      throw new Error("expected ConfigError");
    } catch (error) {
      expect(error).toBeInstanceOf(ConfigError);
      expect((error as ConfigError).code).toBe("invalid_config");
    }
    expect(
      resolveConfig({ ...baseConfig(), retrieval: { rerank: false } }, {}).retrieval.rerank,
    ).toBe(false);
  });

  it("rejects invalid values with actionable ConfigError", () => {
    const invalid = baseConfig();
    invalid.retrieval = { topK: 0, maxContextChars: 10 };
    expect(() => resolveConfig(invalid, {})).toThrow(ConfigError);
    const invalidLanguage = { ...baseConfig(), language: "fr" } as unknown as RagConfig;
    expect(() => resolveConfig(invalidLanguage, {})).toThrow(ConfigError);
    const invalidIngest = baseConfig();
    invalidIngest.ingest = { parseConcurrency: 0 };
    expect(() => resolveConfig(invalidIngest, {})).toThrow(ConfigError);
  });
});

describe("dataDir side effects", () => {
  it("resolveConfig does not create directories", () => {
    const temp = mkdtempSync(path.join(os.tmpdir(), "ayaka-config-"));
    const dataDir = path.join(temp, "kb");
    resolveConfig({ ...baseConfig(), dataDir }, {});
    expect(() => rmSync(dataDir, { recursive: true, force: true })).not.toThrow();
    rmSync(temp, { recursive: true, force: true });
  });
});
