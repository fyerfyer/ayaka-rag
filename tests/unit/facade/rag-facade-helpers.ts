import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect } from "vitest";
import type { ParseResult, ParserSource } from "../../../src/adapters.js";
import { Rag } from "../../../src/client.js";
import type { RagConfig, RagDependencies } from "../../../src/contracts/config.js";
import { makeBlockId } from "../../../src/domain/ids.js";
import { NORMALIZER_VERSION } from "../../../src/domain/versions.js";
import { FakeEmbeddingServer } from "../../fakes/fake-embedding-server.js";
import { FakeParser } from "../../fakes/fake-parser.js";
import { FakeVectorStore } from "../../fakes/fake-vector-store.js";

export function singleChunkResult(source: ParserSource): ParseResult {
  return {
    title: "Facade Document",
    pages: [{ documentId: source.documentId, pageIndex: 1, width: null, height: null }],
    blocks: [
      {
        id: makeBlockId(source.documentId, 1, 0),
        documentId: source.documentId,
        pageIndex: 1,
        orderIndex: 0,
        type: "text",
        text: "Facade searchable apples content.",
        sectionPath: ["Body"],
        bbox: null,
        level: null,
        metadata: {},
      },
    ],
    tables: [],
    cells: [],
    imageAssets: [],
    parserVersion: "fake-parser-1",
    parserFingerprint: "fake-parser-fingerprint",
    normalizerVersion: NORMALIZER_VERSION,
  };
}

export async function expectError(
  promise: Promise<unknown>,
  errorClass: new (...args: never[]) => Error,
  code?: string,
): Promise<Error> {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(errorClass);
    if (code !== undefined) {
      expect((error as { code?: string }).code).toBe(code);
    }
    return error as Error;
  }
  throw new Error(`Expected rejection with ${errorClass.name}`);
}

export function createRagFacadeHarness() {
  let tempDir = "";
  let server: FakeEmbeddingServer;
  let serverUrl = "";
  let parser: FakeParser;
  let vectorStore: FakeVectorStore;
  let currentRag: Rag | null = null;

  async function openRag(
    config: RagConfig,
    deps: RagDependencies = { parser, vectorStore },
  ): Promise<Rag> {
    const instance = await Rag.open(config, deps);
    currentRag = instance;
    return instance;
  }

  function baseConfig(overrides: Partial<RagConfig> = {}): RagConfig {
    return {
      dataDir: path.join(tempDir, "kb"),
      embedding: { endpoint: `${serverUrl}/v1/embeddings`, model: "fake-model" },
      ...overrides,
    };
  }

  async function submitAndWait(
    instance: Rag,
    paths: string | string[],
    opts?: { force?: boolean },
  ) {
    const handle = await instance.submitDocuments(paths, opts);
    return await handle.wait();
  }

  function writeDoc(name: string, content = `document bytes for ${name}`): string {
    const docsDir = path.join(tempDir, "docs");
    mkdirSync(docsDir, { recursive: true });
    const filePath = path.join(docsDir, name);
    writeFileSync(filePath, content);
    return filePath;
  }

  async function setup() {
    tempDir = mkdtempSync(path.join(os.tmpdir(), "ayaka-rag-facade-"));
    server = new FakeEmbeddingServer({ dimension: 8 });
    const started = await server.start();
    serverUrl = started.url;
    parser = new FakeParser();
    parser.result = singleChunkResult;
    vectorStore = new FakeVectorStore();
    currentRag = null;
    return { tempDir, server, serverUrl, parser, vectorStore };
  }

  async function cleanup(): Promise<void> {
    if (currentRag !== null) {
      try {
        await currentRag.close();
      } catch {
        // Preserve the test failure that left the instance open.
      }
      currentRag = null;
    }
    await server.close();
    rmSync(tempDir, { recursive: true, force: true });
  }

  return {
    get currentRag() {
      return currentRag;
    },
    set currentRag(value: Rag | null) {
      currentRag = value;
    },
    setup,
    cleanup,
    openRag,
    baseConfig,
    submitAndWait,
    writeDoc,
  };
}
