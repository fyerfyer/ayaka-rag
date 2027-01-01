import { vi } from "vitest";
import { PROJECTION_CONFIG, RERANK_DEFAULTS } from "../../../src/config/index.js";
import type { Table, TableCell } from "../../../src/contracts/documents.js";
import type { Chunk } from "../../../src/domain/chunks.js";
import type { StoredDocument } from "../../../src/domain/documents.js";
import { makeChunkContentHash, makeChunkId, sha256Hex } from "../../../src/domain/ids.js";
import { getChunkingHash } from "../../../src/indexing/chunking/index.js";
import { LexicalIndex } from "../../../src/indexing/lexical.js";
import { buildVectorRecords } from "../../../src/ingestion/document.js";
import {
  RetrievalPipeline,
  type RetrievalPipelineOptions,
} from "../../../src/retrieval/pipeline.js";
import { RerankClient } from "../../../src/retrieval/rerank.js";
import { EvidenceStore } from "../../../src/storage/evidence/index.js";
import { type Db, openDatabase } from "../../../src/storage/sqlite.js";
import { FakeEmbedder } from "../../fakes/fake-embedder.js";
import { FakeVectorStore } from "../../fakes/fake-vector-store.js";

export function keywordVector(text: string): number[] {
  const lower = text.toLowerCase();
  if (lower.includes("alpha")) return [1, 0, 0, 0];
  if (lower.includes("beta")) return [0, 1, 0, 0];
  if (lower.includes("gamma")) return [0, 0, 1, 0];
  return [0, 0, 0, 1];
}

export function makeDocument(
  documentId: string,
  title = "Document Title",
  overrides: Partial<StoredDocument> = {},
): StoredDocument {
  return {
    id: documentId,
    version: 1,
    sourcePath: `/private/${documentId}.pdf`,
    sourceHash: sha256Hex(`source-${documentId}`),
    filename: `${documentId}.pdf`,
    title,
    pageCount: 3,
    parserVersion: "parser-1",
    parserFingerprint: "fp-1",
    normalizerVersion: "2",
    createdAt: "2026-12-27T00:00:00Z",
    metadata: {},
    userMetadata: {},
    ...overrides,
  };
}

export function makeChunk(
  documentId: string,
  chunkIndex: number,
  text: string,
  overrides: Partial<Chunk> = {},
): Chunk {
  return {
    id: makeChunkId(documentId, chunkIndex),
    documentId,
    chunkIndex,
    text,
    embeddingText: text,
    pageStart: 1,
    pageEnd: 1,
    sectionPath: ["Section"],
    blockIds: [`b-${chunkIndex}`],
    chunkType: "text",
    contentHash: makeChunkContentHash(text),
    tableId: null,
    cellIds: [],
    rowIndex: null,
    headerPath: [],
    unit: "",
    metadata: {},
    ...overrides,
  };
}

export interface StructuredRetrievalContext {
  db: Db;
  store: EvidenceStore;
  vectorStore: FakeVectorStore;
  embedder: FakeEmbedder;
  lexical: LexicalIndex;
}

export function createStructuredRetrievalHarness() {
  let db: Db;
  let store: EvidenceStore;
  let vectorStore: FakeVectorStore;
  let embedder: FakeEmbedder;
  let lexical: LexicalIndex;

  async function commitDoc(
    document: StoredDocument,
    chunks: Chunk[],
    tables: Table[] = [],
    cells: TableCell[] = [],
  ): Promise<void> {
    const vectors = await embedder.embed(chunks.map((chunk) => chunk.embeddingText));
    const records = buildVectorRecords(document.id, chunks, vectors);
    if (records.length > 0) await vectorStore.upsert(records);
    store.commitDocument({
      document,
      pages: [],
      blocks: [],
      tables,
      cells,
      chunks,
      chunking: { strategy: "section_max", maxChars: 1800, maxEmbeddingChars: 12000 },
      chunkingHash: getChunkingHash(),
      embedding: { model: "embed-model", normalize: true, dimension: 4 },
      vectorStore: { name: vectorStore.name, collection: vectorStore.collection },
      projections: PROJECTION_CONFIG,
    });
  }

  function makeHeaderCells(tableId: string, documentId: string, labels: string[]): TableCell[] {
    return labels.map((text, colIndex) => ({
      id: `${tableId}-h-${colIndex}`,
      tableId,
      documentId,
      rowIndex: 0,
      colIndex,
      rowSpan: 1,
      colSpan: 1,
      text,
      isHeader: true,
      rowHeaderPath: [],
      colHeaderPath: [],
      normalizedText: "",
      numberValue: null,
      unit: "",
      scale: 1,
    }));
  }

  function makePipeline(overrides: Partial<RetrievalPipelineOptions> = {}): RetrievalPipeline {
    return new RetrievalPipeline({
      store,
      lexical,
      vectorStore,
      embedder,
      embeddingModel: "embed-model",
      embeddingNormalize: true,
      chunkingHash: getChunkingHash(),
      defaultTopK: 5,
      defaultMaxContextChars: 14_000,
      ...overrides,
    });
  }

  function makeRerankClient(
    url: string,
    overrides: Partial<ConstructorParameters<typeof RerankClient>[0]> = {},
  ): RerankClient {
    return new RerankClient({
      endpoint: `${url}/rerank`,
      timeoutMs: 2_000,
      maxCandidates: RERANK_DEFAULTS.maxCandidates,
      maxTextChars: 4_000,
      ...overrides,
    });
  }
  function setup(): StructuredRetrievalContext {
    db = openDatabase(":memory:");
    store = new EvidenceStore(db);
    vectorStore = new FakeVectorStore({ name: "fake-vector", collection: "fake_chunks" });
    embedder = new FakeEmbedder({ dimension: 4, response: (texts) => texts.map(keywordVector) });
    lexical = new LexicalIndex(db, { stopwords: new Set(["the"]) });
    return { db, store, vectorStore, embedder, lexical };
  }

  function cleanup(): void {
    vi.restoreAllMocks();
    if (db.open) db.close();
  }

  return {
    setup,
    cleanup,
    commitDoc,
    makeHeaderCells,
    makePipeline,
    makeRerankClient,
  };
}
