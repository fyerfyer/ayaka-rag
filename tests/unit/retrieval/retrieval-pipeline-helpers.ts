import { expect } from "vitest";
import type { VectorRecord } from "../../../src/adapters.js";
import { PROJECTION_CONFIG } from "../../../src/config/index.js";
import type { Chunk } from "../../../src/domain/chunks.js";
import type { StoredDocument } from "../../../src/domain/documents.js";
import { makeChunkContentHash, makeChunkId, sha256Hex } from "../../../src/domain/ids.js";
import { LexicalIndex } from "../../../src/indexing/lexical.js";
import {
  RetrievalPipeline,
  type RetrievalPipelineOptions,
} from "../../../src/retrieval/pipeline.js";
import { EvidenceStore } from "../../../src/storage/evidence/index.js";
import { type Db, openDatabase } from "../../../src/storage/sqlite.js";
import { FakeEmbedder } from "../../fakes/fake-embedder.js";
import { FakeVectorStore } from "../../fakes/fake-vector-store.js";

export type ErrorConstructor = new (...args: never[]) => Error;

export function keywordVector(text: string): number[] {
  const lower = text.toLowerCase();
  if (lower.includes("alpha")) return [1, 0, 0, 0];
  if (lower.includes("beta")) return [0, 1, 0, 0];
  if (lower.includes("gamma")) return [0, 0, 1, 0];
  return [0, 0, 0, 1];
}

export function makeKeywordEmbedder(): FakeEmbedder {
  return new FakeEmbedder({
    dimension: 4,
    response: (texts) => texts.map(keywordVector),
  });
}

export function pageRange(pageStart: number, pageEnd: number): number[] {
  const pages: number[] = [];
  for (let page = pageStart; page <= pageEnd; page += 1) pages.push(page);
  return pages;
}

export function makeDocument(
  documentId: string,
  title: string,
  overrides: Partial<StoredDocument> = {},
): StoredDocument {
  return {
    id: documentId,
    version: 1,
    sourcePath: `/docs/${documentId}.pdf`,
    sourceHash: sha256Hex(`source-${documentId}`),
    filename: `${documentId}.pdf`,
    title,
    pageCount: 3,
    parserVersion: "mineru-2026",
    parserFingerprint: "fingerprint-1",
    normalizerVersion: "2",
    createdAt: "2026-12-24T00:00:00Z",
    metadata: {},
    userMetadata: {},
    ...overrides,
  };
}

export function makeChunk(
  documentId: string,
  chunkIndex: number,
  text: string,
  overrides: Partial<Chunk> & { chunkType?: string } = {},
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
  } as Chunk;
}

export async function expectRejection(
  promise: Promise<unknown>,
  errorClass: ErrorConstructor,
  code: string,
): Promise<Error> {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(errorClass);
    expect(error).toMatchObject({ code });
    return error as Error;
  }
  throw new Error(`Expected rejection with code ${code}`);
}

export interface RetrievalPipelineContext {
  db: Db;
  store: EvidenceStore;
  vectorStore: FakeVectorStore;
  embedder: FakeEmbedder;
  lexical: LexicalIndex;
  pipeline: RetrievalPipeline;
}

export function createRetrievalPipelineHarness() {
  let db: Db;
  let store: EvidenceStore;
  let vectorStore: FakeVectorStore;
  let embedder: FakeEmbedder;
  let lexical: LexicalIndex;
  let pipeline: RetrievalPipeline;

  function makePipeline(overrides: Partial<RetrievalPipelineOptions>): RetrievalPipeline {
    return new RetrievalPipeline({
      store,
      lexical,
      vectorStore,
      embedder,
      embeddingModel: "embed-model",
      embeddingNormalize: true,
      chunkingHash: "chunking-hash",
      defaultTopK: 5,
      defaultMaxContextChars: 14_000,
      ...overrides,
    });
  }

  async function commitDoc(document: StoredDocument, chunks: Chunk[]): Promise<void> {
    const vectors = await embedder.embed(chunks.map((chunk) => chunk.embeddingText));
    const records: VectorRecord[] = chunks.map((chunk, index) => ({
      documentId: document.id,
      chunkId: chunk.id,
      vectorHash: sha256Hex(chunk.embeddingText),
      vector: vectors[index] ?? [],
      payload: {
        documentId: document.id,
        chunkId: chunk.id,
        vectorHash: sha256Hex(chunk.embeddingText),
        chunkType: chunk.chunkType,
        pages: pageRange(chunk.pageStart, chunk.pageEnd),
        chunkIndex: chunk.chunkIndex,
        sectionPath: [...chunk.sectionPath],
        blockIds: [...chunk.blockIds],
        tableId: chunk.tableId,
        rowIndex: chunk.rowIndex,
        cellIds: [...chunk.cellIds],
        headerPath: [...chunk.headerPath],
        unit: chunk.unit,
      },
    }));
    if (records.length > 0) {
      await vectorStore.upsert(records);
    }
    store.commitDocument({
      document,
      pages: [],
      blocks: [],
      tables: [],
      cells: [],
      chunks,
      chunking: { strategy: "section_max", maxChars: 1800, maxEmbeddingChars: 12000 },
      chunkingHash: "chunking-hash",
      embedding: { model: "embed-model", normalize: true, dimension: embedder.dimension },
      vectorStore: { name: vectorStore.name, collection: vectorStore.collection },
      projections: PROJECTION_CONFIG,
    });
  }

  function seedIndex(): {
    doc1: StoredDocument;
    doc2: StoredDocument;
    doc1Chunks: Chunk[];
    doc2Chunks: Chunk[];
  } {
    const doc1 = makeDocument("doc-aaaaaaaaaaaaaaaa", "Document One");
    const doc1Chunks = [
      makeChunk(doc1.id, 0, "Alpha apples are tasty.", {
        embeddingText: "alpha",
        pageStart: 1,
        pageEnd: 1,
        sectionPath: ["Fruit"],
        blockIds: ["b-fruit"],
      }),
      makeChunk(doc1.id, 1, "Alpha beta bananas.", {
        embeddingText: "alpha",
        pageStart: 2,
        pageEnd: 2,
        sectionPath: ["Fruit", "Bananas"],
        blockIds: ["b-banana"],
      }),
    ];
    const doc2 = makeDocument("doc-bbbbbbbbbbbbbbbb", "Document Two", {
      parserVersion: null,
    });
    const doc2Chunks = [
      makeChunk(doc2.id, 0, "Gamma grapes only.", {
        embeddingText: "gamma",
        pageStart: 1,
        pageEnd: 2,
        sectionPath: ["Grapes"],
        blockIds: ["b-grape"],
      }),
    ];
    return { doc1, doc2, doc1Chunks, doc2Chunks };
  }

  async function seedReadyIndex(): Promise<{
    doc1: StoredDocument;
    doc2: StoredDocument;
    doc1Chunks: Chunk[];
    doc2Chunks: Chunk[];
  }> {
    const data = seedIndex();
    await commitDoc(data.doc1, data.doc1Chunks);
    await commitDoc(data.doc2, data.doc2Chunks);
    vectorStore.resetCalls();
    embedder.resetCalls();
    return data;
  }
  function setup(): RetrievalPipelineContext {
    db = openDatabase(":memory:");
    store = new EvidenceStore(db);
    vectorStore = new FakeVectorStore({ name: "fake-vector", collection: "fake_chunks" });
    embedder = makeKeywordEmbedder();
    lexical = new LexicalIndex(db, { stopwords: new Set(["the"]) });
    pipeline = new RetrievalPipeline({
      store,
      lexical,
      vectorStore,
      embedder,
      embeddingModel: "embed-model",
      embeddingNormalize: true,
      chunkingHash: "chunking-hash",
      defaultTopK: 5,
      defaultMaxContextChars: 14_000,
    });
    return { db, store, vectorStore, embedder, lexical, pipeline };
  }

  function cleanup(): void {
    if (db.open) db.close();
  }

  return {
    setup,
    cleanup,
    makePipeline,
    commitDoc,
    seedIndex,
    seedReadyIndex,
  };
}
