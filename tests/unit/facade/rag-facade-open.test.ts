import { existsSync, readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Rag } from "../../../src/client.js";
import type { RagConfig } from "../../../src/contracts/config.js";
import { ConfigError, RagLockedError } from "../../../src/errors.js";
import type { FakeEmbeddingServer } from "../../fakes/fake-embedding-server.js";
import { FakeParser } from "../../fakes/fake-parser.js";
import { FakeVectorStore } from "../../fakes/fake-vector-store.js";
import { createRagFacadeHarness, expectError } from "./rag-facade-helpers.js";

const harness = createRagFacadeHarness();
const { openRag, baseConfig } = harness;

let tempDir: string;
let server: FakeEmbeddingServer;
let serverUrl: string;
let parser: FakeParser;
let vectorStore: FakeVectorStore;

describe("Rag facade", () => {
  beforeEach(async () => {
    const ctx = await harness.setup();
    tempDir = ctx.tempDir;
    server = ctx.server;
    serverUrl = ctx.serverUrl;
    parser = ctx.parser;
    vectorStore = ctx.vectorStore;
  });

  afterEach(async () => await harness.cleanup());

  it("rejects invalid configuration with ConfigError before creating the KB", async () => {
    const kbDir = path.join(tempDir, "kb-invalid");
    const validEmbedding = {
      endpoint: "http://127.0.0.1:1/v1/embeddings",
      model: "fake-model",
    };
    const deps = { parser, vectorStore };
    delete process.env.AYAKA_TEST_MISSING_KEY;

    const missingEmbedding = await expectError(
      Rag.open({ dataDir: kbDir } as unknown as RagConfig, deps),
      ConfigError,
      "missing_embedding",
    );
    expect(missingEmbedding.message).toContain("embedding");

    await expectError(
      Rag.open(
        baseConfig({
          dataDir: kbDir,
          embedding: { endpoint: " ", model: "fake-model" },
        }),
        deps,
      ),
      ConfigError,
    );
    await expectError(
      Rag.open(
        baseConfig({
          dataDir: kbDir,
          embedding: { endpoint: "http://embed.test/v1/embeddings", model: "" },
        }),
        deps,
      ),
      ConfigError,
    );
    await expectError(
      Rag.open(
        baseConfig({
          dataDir: kbDir,
          embedding: { endpoint: "ftp://embed.test/v1/embeddings", model: "fake-model" },
        }),
        deps,
      ),
      ConfigError,
    );
    await expectError(Rag.open({ dataDir: "", embedding: validEmbedding }, deps), ConfigError);
    await expectError(
      Rag.open(
        baseConfig({
          dataDir: kbDir,
          language: "fr" as unknown as RagConfig["language"],
        }),
        deps,
      ),
      ConfigError,
    );
    await expectError(Rag.open({ dataDir: kbDir, embedding: validEmbedding }), ConfigError);
    await expectError(
      Rag.open(
        { dataDir: kbDir, embedding: validEmbedding, mineru: { baseUrl: "http://mineru.test" } },
        deps,
      ),
      ConfigError,
    );
    await expectError(
      Rag.open({ dataDir: kbDir, embedding: validEmbedding }, { parser }),
      ConfigError,
    );
    const ambiguous = await expectError(
      Rag.open(
        baseConfig({
          dataDir: kbDir,
          embedding: {
            endpoint: "http://embed.test/v1/embeddings",
            model: "fake-model",
            apiKey: "super-secret",
            apiKeyEnv: "AYAKA_TEST_OTHER_KEY",
          },
        }),
        deps,
      ),
      ConfigError,
    );
    expect(ambiguous.message).not.toContain("super-secret");
    await expectError(
      Rag.open(
        baseConfig({
          dataDir: kbDir,
          embedding: {
            endpoint: "http://embed.test/v1/embeddings",
            model: "fake-model",
            apiKeyEnv: "AYAKA_TEST_MISSING_KEY",
          },
        }),
        deps,
      ),
      ConfigError,
      "missing_secret",
    );
    expect(existsSync(kbDir)).toBe(false);
    expect(server.requests).toHaveLength(0);
    expect(parser.closeCalls).toBe(0);
    expect(vectorStore.calls.close).toBe(0);
  });

  it("does not close injected adapters when open fails after SQLite initialization", async () => {
    const kbDir = path.join(tempDir, "kb-open-failure");
    const instancePromise = Rag.open(
      {
        dataDir: kbDir,
        embedding: { endpoint: `${serverUrl}/v1/embeddings`, model: "fake-model" },
        qdrant: { url: "not a url" },
      },
      { parser },
    );
    await expect(instancePromise).rejects.toThrow();
    expect(parser.closeCalls).toBe(0);
    expect(vectorStore.calls.close).toBe(0);
    expect(server.requests).toHaveLength(0);
    expect(existsSync(path.join(kbDir, "ayaka.sqlite3"))).toBe(true);
    expect(existsSync(path.join(kbDir, ".rag.lock"))).toBe(false);

    const reopened = await Rag.open(baseConfig({ dataDir: kbDir }), {
      parser: new FakeParser(),
      vectorStore: new FakeVectorStore(),
    });
    expect((await reopened.status()).state).toBe("empty");
    await reopened.close();
  });

  it("holds one exclusive .rag.lock per dataDir and allows reopen after close", async () => {
    const lockPath = path.join(tempDir, "kb", ".rag.lock");
    const first = await openRag(baseConfig());
    expect(existsSync(lockPath)).toBe(true);

    const dbFile = path.join(tempDir, "kb", "ayaka.sqlite3");
    const dbBefore = readFileSync(dbFile);
    const locked = await expectError(
      Rag.open(baseConfig(), { parser, vectorStore }),
      RagLockedError,
      "rag_locked",
    );
    expect(readFileSync(dbFile).equals(dbBefore)).toBe(true);
    expect(locked.name).toBe("RagLockedError");
    expect((locked as RagLockedError).owner).toMatchObject({
      pid: process.pid,
      hostname: os.hostname(),
      owner: expect.stringContaining("rag:"),
    });
    expect(existsSync(lockPath)).toBe(true);

    await first.close();
    harness.currentRag = null;
    expect(existsSync(lockPath)).toBe(false);

    const reopened = await openRag(baseConfig());
    expect((await reopened.status()).state).toBe("empty");
    await reopened.close();
    harness.currentRag = null;
    expect(existsSync(lockPath)).toBe(false);
  });

  it("reports not_ready when the vector store is unavailable even for an empty KB", async () => {
    vectorStore.countError = new Error("qdrant is down");
    const instance = await openRag(baseConfig());
    const status = await instance.status();
    expect(status.state).toBe("not_ready");
    expect(status.vectorStore).toEqual({
      count: null,
      matchesChunks: null,
      error: "qdrant is down",
    });
    expect(
      status.issues.some(
        (issue) =>
          issue.code === "vector_store_unavailable" &&
          issue.message.includes("vector store unavailable"),
      ),
    ).toBe(true);
  });
});
