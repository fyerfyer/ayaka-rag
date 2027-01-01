import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { ParseResult, ParserSource } from "../../../src/adapters.js";
import { openRagInternal, Rag } from "../../../src/client.js";
import type { ResolvedQueueConfig } from "../../../src/config/index.js";
import type { RagConfig } from "../../../src/contracts/config.js";
import { makeBlockId } from "../../../src/domain/ids.js";
import { NORMALIZER_VERSION } from "../../../src/domain/versions.js";
import { VectorStoreError } from "../../../src/errors.js";
import { FakeEmbeddingServer } from "../../fakes/fake-embedding-server.js";
import { FakeParser } from "../../fakes/fake-parser.js";
import { FakeVectorStore } from "../../fakes/fake-vector-store.js";

export function makeResult(source: ParserSource, text: string): ParseResult {
  return {
    title: `Doc ${source.filename}`,
    pages: [{ documentId: source.documentId, pageIndex: 1, width: null, height: null }],
    blocks: [
      {
        id: makeBlockId(source.documentId, 1, 0),
        documentId: source.documentId,
        pageIndex: 1,
        orderIndex: 0,
        type: "text",
        text,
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

export function defaultParserResult(source: ParserSource): ParseResult {
  const content = Buffer.from(source.bytes).toString("utf8");
  return makeResult(source, `Searchable ${source.filename} ${content}`);
}

export function stagedFiles(dataDir: string): string[] {
  const root = path.join(dataDir, "cache", "submissions");
  if (!existsSync(root)) return [];
  const files: string[] = [];
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const fullPath = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(fullPath);
      else files.push(fullPath);
    }
  };
  walk(root);
  return files;
}

export function bytes(text: string): Uint8Array {
  return new TextEncoder().encode(text);
}

export class FailOnceVectorStore extends FakeVectorStore {
  private attempts = 0;
  override async upsert(records: Parameters<FakeVectorStore["upsert"]>[0]): Promise<void> {
    this.attempts += 1;
    if (this.attempts === 1) {
      throw new VectorStoreError("temporary vector failure", {
        code: "unavailable",
        retryable: true,
      });
    }
    await super.upsert(records);
  }
}

export class FailSecondUpsertVectorStore extends FakeVectorStore {
  private attempts = 0;
  override async upsert(records: Parameters<FakeVectorStore["upsert"]>[0]): Promise<void> {
    this.attempts += 1;
    if (this.attempts === 2) {
      throw new VectorStoreError("temporary second-document failure", {
        code: "unavailable",
        retryable: true,
      });
    }
    await super.upsert(records);
  }
}

export function createDocumentInputsHarness() {
  let tempDir = "";
  let dataDir = "";
  let server: FakeEmbeddingServer;
  let serverUrl = "";
  let parser: FakeParser;
  let vectorStore: FakeVectorStore;
  let rag: Rag | null = null;

  function baseConfig(overrides: Partial<RagConfig> = {}): RagConfig {
    return {
      dataDir,
      embedding: { endpoint: `${serverUrl}/v1/embeddings`, model: "fake-model" },
      ...overrides,
    };
  }

  async function openRag(
    options: {
      deps?: { parser: FakeParser; vectorStore: FakeVectorStore };
      queueOverrides?: Partial<ResolvedQueueConfig>;
    } = {},
  ): Promise<Rag> {
    const deps = options.deps ?? { parser, vectorStore };
    if (options.queueOverrides === undefined) {
      const instance = await Rag.open(baseConfig(), deps);
      rag = instance;
      return instance;
    }
    const instance = await openRagInternal(baseConfig(), deps, options.queueOverrides);
    rag = instance;
    return instance;
  }

  async function setup() {
    tempDir = mkdtempSync(path.join(os.tmpdir(), "ayaka-document-inputs-"));
    dataDir = path.join(tempDir, "kb");
    server = new FakeEmbeddingServer({ dimension: 8 });
    serverUrl = (await server.start()).url;
    parser = new FakeParser();
    parser.result = defaultParserResult;
    vectorStore = new FakeVectorStore();
    rag = null;
    return { tempDir, dataDir, server, serverUrl, parser, vectorStore };
  }

  async function cleanup(): Promise<void> {
    if (rag !== null) {
      try {
        await rag.close();
      } catch {
        // Preserve the test failure that left the instance open.
      }
      rag = null;
    }
    await server.close();
    rmSync(tempDir, { recursive: true, force: true });
  }

  return { setup, cleanup, baseConfig, openRag };
}
