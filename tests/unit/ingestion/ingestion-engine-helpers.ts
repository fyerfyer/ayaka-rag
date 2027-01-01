import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { Block, Page, ParseResult, ParserSource } from "../../../src/adapters.js";
import { makeBlockId, makeDocumentId, sha256Hex } from "../../../src/domain/ids.js";
import { NORMALIZER_VERSION } from "../../../src/domain/versions.js";
import { getChunkingHash } from "../../../src/indexing/chunking/index.js";
import {
  type DocumentProcessContext,
  DocumentProcessor,
  type DocumentProcessorOptions,
  type ParsedDocumentOutcome,
} from "../../../src/ingestion/document-processor.js";
import { IngestionEngine, type IngestionEngineOptions } from "../../../src/ingestion/engine.js";
import { ArtifactStore } from "../../../src/storage/artifacts.js";
import { EvidenceStore } from "../../../src/storage/evidence/index.js";
import { type Db, openDatabase } from "../../../src/storage/sqlite.js";
import { FakeEmbedder } from "../../fakes/fake-embedder.js";
import { FakeParser } from "../../fakes/fake-parser.js";
import { FakeVectorStore } from "../../fakes/fake-vector-store.js";

export function requireString(value: string | undefined, label: string): string {
  if (value === undefined) throw new Error(`Expected ${label} to be defined`);
  return value;
}

export function makePage(documentId: string, pageIndex: number): Page {
  return { documentId, pageIndex, width: null, height: null };
}

export function makeTextBlock(
  documentId: string,
  pageIndex: number,
  orderIndex: number,
  text: string,
  sectionPath: string[] = ["Section"],
): Block {
  return {
    id: makeBlockId(documentId, pageIndex, orderIndex),
    documentId,
    pageIndex,
    orderIndex,
    type: "text",
    text,
    sectionPath,
    bbox: null,
    level: null,
    metadata: {},
  };
}

export interface TextResultOptions {
  title?: string;
  pages?: number;
  blocks?: (documentId: string) => Block[];
  cacheHit?: boolean;
  parserVersion?: string;
}

export function textResult(source: ParserSource, options: TextResultOptions = {}): ParseResult {
  const pageCount = options.pages ?? 1;
  const pages: Page[] = [];
  for (let pageIndex = 1; pageIndex <= pageCount; pageIndex += 1) {
    pages.push(makePage(source.documentId, pageIndex));
  }
  return {
    title: options.title ?? `Title ${source.filename}`,
    pages,
    blocks: options.blocks?.(source.documentId) ?? [
      makeTextBlock(source.documentId, 1, 0, `Content of ${source.filename}`),
    ],
    tables: [],
    cells: [],
    imageAssets: [],
    parserVersion: options.parserVersion ?? "fake-parser-1",
    parserFingerprint: "fake-parser-fingerprint",
    normalizerVersion: NORMALIZER_VERSION,
    ...(options.cacheHit === undefined ? {} : { cacheHit: options.cacheHit }),
  };
}

export interface IngestionEngineContext {
  tempDir: string;
  dataDir: string;
  db: Db;
  store: EvidenceStore;
  artifacts: ArtifactStore;
  parser: FakeParser;
  vectorStore: FakeVectorStore;
  embedder: FakeEmbedder;
  engine: IngestionEngine;
}

export function createIngestionEngineHarness() {
  let tempDir = "";
  let dataDir = "";
  let db: Db;
  let store: EvidenceStore;
  let artifacts: ArtifactStore;
  let parser: FakeParser;
  let vectorStore: FakeVectorStore;
  let embedder: FakeEmbedder;
  let engine: IngestionEngine;

  function makeEngine(overrides: Partial<IngestionEngineOptions> = {}): IngestionEngine {
    return new IngestionEngine({
      store,
      artifacts,
      parser,
      embedder,
      vectorStore,
      embeddingModel: "fake-embed",
      embeddingNormalize: true,
      parseConcurrency: 2,
      embedBatchSize: 8,
      upsertBatchSize: 256,
      ...overrides,
    });
  }

  function writeInput(relativePath: string, content = `bytes:${relativePath}`): string {
    const fullPath = path.join(tempDir, "inputs", relativePath);
    mkdirSync(path.dirname(fullPath), { recursive: true });
    writeFileSync(fullPath, content);
    return fullPath;
  }

  function makeProcessor(overrides: Partial<DocumentProcessorOptions> = {}): DocumentProcessor {
    return new DocumentProcessor({
      store,
      artifacts,
      embedder,
      vectorStore,
      embeddingModel: "fake-embed",
      embeddingNormalize: true,
      embedBatchSize: 8,
      upsertBatchSize: 256,
      chunkingHash: getChunkingHash(),
      ...overrides,
    });
  }

  function makeProcessOutcome(
    filename: string,
    content: string,
    buildResult: (source: ParserSource) => ParseResult,
  ): ParsedDocumentOutcome {
    const bytes = new TextEncoder().encode(content);
    const sourceHash = sha256Hex(bytes);
    const documentId = makeDocumentId(sourceHash);
    const ref = { path: `/virtual/${filename}`, filename };
    const source: ParserSource = { ...ref, documentId, sourceHash, bytes };
    return {
      entryIndex: 0,
      ref,
      readPath: ref.path,
      metadata: {},
      staged: false,
      bytes,
      sourceHash,
      documentId,
      fingerprint: "fake-parser-fingerprint",
      version: 1,
      replaceDocumentIds: [],
      parseResult: buildResult(source),
    };
  }

  function makeProcessContext(
    ensuredCollections: Map<string, true> = new Map(),
  ): DocumentProcessContext {
    const controller = new AbortController();
    return {
      emit: () => {},
      signal: controller.signal,
      externalSignal: controller.signal,
      throwIfCancelled: () => {},
      ensuredCollections,
    };
  }

  function setup(): IngestionEngineContext {
    tempDir = mkdtempSync(path.join(os.tmpdir(), "ayaka-engine-"));
    dataDir = path.join(tempDir, "kb");
    db = openDatabase(path.join(dataDir, "ayaka.sqlite3"));
    store = new EvidenceStore(db);
    artifacts = new ArtifactStore(dataDir);
    parser = new FakeParser();
    vectorStore = new FakeVectorStore();
    embedder = new FakeEmbedder({ dimension: 4 });
    engine = makeEngine();
    return { tempDir, dataDir, db, store, artifacts, parser, vectorStore, embedder, engine };
  }

  function cleanup(): void {
    if (db.open) db.close();
    rmSync(tempDir, { recursive: true, force: true });
  }

  function setParser(next: FakeParser): FakeParser {
    parser = next;
    return next;
  }

  return {
    setup,
    cleanup,
    setParser,
    makeEngine,
    writeInput,
    makeProcessor,
    makeProcessOutcome,
    makeProcessContext,
  };
}
