import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect } from "vitest";
import type {
  Block,
  Page,
  ParseContext,
  ParseResult,
  ParserSource,
  VectorRecord,
} from "../../../src/adapters.js";
import type { Rag } from "../../../src/client.js";
import type { ResolvedQueueConfig } from "../../../src/config/index.js";
import type { RagConfig } from "../../../src/contracts/config.js";
import { makeBlockId } from "../../../src/domain/ids.js";
import { NORMALIZER_VERSION } from "../../../src/domain/versions.js";
import { ParserError, VectorStoreError } from "../../../src/errors.js";
import { getJob } from "../../../src/queue/sqlite/index.js";
import { openDatabase } from "../../../src/storage/sqlite.js";
import { FakeEmbeddingServer } from "../../fakes/fake-embedding-server.js";
import { FakeParser } from "../../fakes/fake-parser.js";
import { FakeVectorStore } from "../../fakes/fake-vector-store.js";
import { openRagForTest } from "../../helpers/queue-timing.js";

export function makeTextBlock(
  documentId: string,
  pageIndex: number,
  orderIndex: number,
  text: string,
): Block {
  return {
    id: makeBlockId(documentId, pageIndex, orderIndex),
    documentId,
    pageIndex,
    orderIndex,
    type: "text",
    text,
    sectionPath: ["Body"],
    bbox: null,
    level: null,
    metadata: {},
  };
}

export function textResult(source: ParserSource, text?: string): ParseResult {
  const page: Page = { documentId: source.documentId, pageIndex: 1, width: null, height: null };
  return {
    title: `Doc ${source.filename}`,
    pages: [page],
    blocks: [
      makeTextBlock(source.documentId, 1, 0, text ?? `searchable content of ${source.filename}`),
    ],
    tables: [],
    cells: [],
    imageAssets: [],
    parserVersion: "fake-1",
    parserFingerprint: "fake-parser-fingerprint",
    normalizerVersion: NORMALIZER_VERSION,
  };
}

export class FlakyVectorStore extends FakeVectorStore {
  retryableFailAt: number | null = null;
  permanentFailAt: number | null = null;
  failedAttempts = 0;
  totalUpsertAttempts = 0;

  override async upsert(records: VectorRecord[]): Promise<void> {
    this.totalUpsertAttempts += 1;
    if (this.permanentFailAt === this.totalUpsertAttempts) {
      this.failedAttempts += 1;
      throw new VectorStoreError("permanent upsert failure", {
        code: "operation_failed",
        retryable: false,
      });
    }
    if (this.retryableFailAt === this.totalUpsertAttempts) {
      this.failedAttempts += 1;
      throw new VectorStoreError("temporary upsert failure", {
        code: "unavailable",
        retryable: true,
      });
    }
    await super.upsert(records);
  }
}

export async function waitUntil(
  condition: () => boolean | Promise<boolean>,
  timeoutMs = 5000,
  label = "condition",
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await condition()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`Timed out waiting for ${label}`);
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

export function createSqliteQueueHarness() {
  let tempDir = "";
  let dataDir = "";
  let dbPath = "";
  let server: FakeEmbeddingServer;
  let serverUrl = "";
  let parser: FakeParser;
  let vectorStore: FlakyVectorStore;
  let rags: Rag[] = [];

  function writeFile(name: string, content = `bytes for ${name}`): string {
    const dir = path.join(tempDir, "inputs");
    mkdirSync(dir, { recursive: true });
    const filePath = path.join(dir, name);
    writeFileSync(filePath, content);
    return filePath;
  }

  async function openRag(
    options: {
      overrides?: Partial<ResolvedQueueConfig>;
      deps?: { parser: FakeParser; vectorStore: FakeVectorStore };
      embeddingModel?: string;
    } = {},
  ): Promise<Rag> {
    const config: RagConfig = {
      dataDir,
      language: "en",
      embedding: {
        endpoint: `${serverUrl}/v1/embeddings`,
        model: options.embeddingModel ?? "fake-embed-model",
        batchSize: 8,
        timeoutMs: 5000,
      },
      ingest: { parseConcurrency: 2, upsertBatchSize: 2 },
    };
    const rag = await openRagForTest(
      config,
      options.deps ?? { parser, vectorStore },
      options.overrides,
    );
    rags.push(rag);
    return rag;
  }

  function readJob(id: string) {
    const db = openDatabase(dbPath);
    try {
      return getJob(db, id);
    } finally {
      db.close();
    }
  }

  function gatedParserResult(mode: "abort" | "release"): {
    result: (source: ParserSource, context?: ParseContext) => Promise<ParseResult>;
    entered: Promise<void>;
    release: () => void;
    wasAborted: () => boolean;
  } {
    let markEntered: () => void = () => {};
    const entered = new Promise<void>((resolve) => {
      markEntered = resolve;
    });
    let releaseGate: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      releaseGate = resolve;
    });
    let aborted = false;
    const result = async (source: ParserSource, context?: ParseContext) => {
      markEntered();
      await new Promise<void>((resolve, reject) => {
        const signal = context?.signal;
        if (signal?.aborted) {
          aborted = true;
          reject(
            new ParserError("parse aborted", {
              code: "aborted",
              retryable: false,
              cause: signal.reason,
            }),
          );
          return;
        }
        const onAbort = (): void => {
          aborted = true;
          reject(
            new ParserError("parse aborted", {
              code: "aborted",
              retryable: false,
              cause: signal?.reason,
            }),
          );
        };
        signal?.addEventListener("abort", onAbort, { once: true });
        if (mode === "abort") {
          // Only completes via abort signal.
          return;
        }
        void gate.then(() => {
          signal?.removeEventListener("abort", onAbort);
          resolve();
        });
      });
      return textResult(source);
    };
    return { result, entered, release: releaseGate, wasAborted: () => aborted };
  }

  async function setup() {
    rags = [];
    tempDir = mkdtempSync(path.join(os.tmpdir(), "ayaka-sqlite-queue-"));
    dataDir = path.join(tempDir, "kb");
    dbPath = path.join(dataDir, "ayaka.sqlite3");
    server = new FakeEmbeddingServer({ dimension: 8 });
    serverUrl = (await server.start()).url;
    parser = new FakeParser();
    parser.result = (source) => textResult(source);
    vectorStore = new FlakyVectorStore();
    return { tempDir, dataDir, dbPath, server, serverUrl, parser, vectorStore };
  }

  async function cleanup(): Promise<void> {
    for (const rag of rags.reverse()) {
      try {
        await rag.close();
      } catch {
        // Preserve the test failure that left the instance open.
      }
    }
    rags = [];
    await server.close();
    rmSync(tempDir, { recursive: true, force: true });
  }

  function removeRag(target: Rag): void {
    rags = rags.filter((item) => item !== target);
  }

  return {
    setup,
    cleanup,
    writeFile,
    openRag,
    readJob,
    gatedParserResult,
    removeRag,
  };
}
