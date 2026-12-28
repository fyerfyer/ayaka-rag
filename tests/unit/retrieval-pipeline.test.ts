import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { PROJECTION_CONFIG } from "../../src/config/index.js";
import {
  EmbeddingError,
  IndexNotReadyError,
  InvalidArgumentError,
  StorageError,
  VectorStoreError,
} from "../../src/errors.js";
import { LexicalIndex } from "../../src/indexing/lexical.js";
import type { VectorRecord } from "../../src/indexing/vectorstores/types.js";
import {
  type Chunk,
  type Document,
  makeChunkContentHash,
  makeChunkId,
  type SearchOptions,
  sha256Hex,
} from "../../src/models.js";
import { RetrievalPipeline, type RetrievalPipelineOptions } from "../../src/retrieval/pipeline.js";
import { EvidenceStore } from "../../src/storage/evidence-store.js";
import { type Db, openDatabase } from "../../src/storage/sqlite.js";
import { FakeEmbedder } from "../fakes/fake-embedder.js";
import { FakeVectorStore } from "../fakes/fake-vector-store.js";

type ErrorConstructor = new (...args: never[]) => Error;

function keywordVector(text: string): number[] {
  const lower = text.toLowerCase();
  if (lower.includes("alpha")) return [1, 0, 0, 0];
  if (lower.includes("beta")) return [0, 1, 0, 0];
  if (lower.includes("gamma")) return [0, 0, 1, 0];
  return [0, 0, 0, 1];
}

function makeKeywordEmbedder(): FakeEmbedder {
  return new FakeEmbedder({
    dimension: 4,
    response: (texts) => texts.map(keywordVector),
  });
}

function pageRange(pageStart: number, pageEnd: number): number[] {
  const pages: number[] = [];
  for (let page = pageStart; page <= pageEnd; page += 1) pages.push(page);
  return pages;
}

function makeDocument(
  documentId: string,
  title: string,
  overrides: Partial<Document> = {},
): Document {
  return {
    id: documentId,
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
    ...overrides,
  };
}

function makeChunk(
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

async function expectRejection(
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

describe("RetrievalPipeline", () => {
  let db: Db;
  let store: EvidenceStore;
  let vectorStore: FakeVectorStore;
  let embedder: FakeEmbedder;
  let lexical: LexicalIndex;
  let pipeline: RetrievalPipeline;

  beforeEach(() => {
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
  });

  afterEach(() => {
    if (db.open) db.close();
  });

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

  async function commitDoc(document: Document, chunks: Chunk[]): Promise<void> {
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
    doc1: Document;
    doc2: Document;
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
    doc1: Document;
    doc2: Document;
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

  it("returns full SearchResult hits, context, citations, scores, and indexVersion", async () => {
    const { doc1, doc2, doc1Chunks, doc2Chunks } = await seedReadyIndex();
    const manifest = store.getManifest();
    if (manifest === null) throw new Error("expected manifest");

    const result = await pipeline.search("  alpha  ", { topK: 5 });

    expect(Object.keys(result).sort()).toEqual([
      "context",
      "contractVersion",
      "hits",
      "indexVersion",
      "query",
    ]);
    expect(result.contractVersion).toBe("2");
    expect(result.query).toBe("alpha");
    expect(result.indexVersion).toBe(manifest.indexVersion);
    expect(result.hits.map((hit) => hit.citation.chunkId)).toEqual([
      doc1Chunks[0]?.id,
      doc1Chunks[1]?.id,
      doc2Chunks[0]?.id,
    ]);
    expect(result.context).toEqual(result.hits);
    expect(result.hits.map((hit) => hit.rank)).toEqual([1, 2, 3]);

    const first = result.hits[0];
    if (first === undefined) throw new Error("expected first hit");
    expect(Object.keys(first).sort()).toEqual([
      "chunkType",
      "citation",
      "content",
      "rank",
      "scores",
    ]);
    expect(first).toMatchObject({
      content: "Alpha apples are tasty.",
      chunkType: "text",
      rank: 1,
      citation: {
        id: doc1Chunks[0]?.id,
        documentId: doc1.id,
        chunkId: doc1Chunks[0]?.id,
        title: "Document One",
        source: {
          uri: doc1.sourcePath,
          filename: doc1.filename,
          contentHash: doc1.sourceHash,
          parserVersion: "mineru-2026",
        },
        locator: {
          pages: [1],
          sectionPath: ["Fruit"],
          blockIds: ["b-fruit"],
        },
      },
    });
    expect(first.citation.locator).not.toHaveProperty("tableId");
    expect(first.citation.locator).not.toHaveProperty("rowIndex");
    expect(first.citation.locator).not.toHaveProperty("cellIds");
    expect(first.scores?.fused).toBeCloseTo(2 / 61, 12);
    expect(first.scores?.channels).toMatchObject({ dense: 1 });
    expect(first.scores?.channels?.lexical).toBeGreaterThan(0);
    expect(first.scores?.channels?.exact_lexical).toBeUndefined();

    const second = result.hits[1];
    expect(second?.citation.chunkId).toBe(doc1Chunks[1]?.id);
    expect(second?.citation.locator.pages).toEqual([2]);
    expect(second?.scores?.fused).toBeCloseTo(2 / 62, 12);

    const third = result.hits[2];
    if (third === undefined) throw new Error("expected third hit");
    expect(third.citation.chunkId).toBe(doc2Chunks[0]?.id);
    expect(third.citation.documentId).toBe(doc2.id);
    expect(third.citation.title).toBe("Document Two");
    expect(third.citation.locator.pages).toEqual([1, 2]);
    expect(third.citation.locator.sectionPath).toEqual(["Grapes"]);
    expect(third.citation.locator.blockIds).toEqual(["b-grape"]);
    expect(third.citation.source).toEqual({
      uri: doc2.sourcePath,
      filename: doc2.filename,
      contentHash: doc2.sourceHash,
    });
    expect(third.citation.source).not.toHaveProperty("parserVersion");
    expect(third.scores?.fused).toBeCloseTo(1 / 63, 12);
    expect(third.scores?.channels).toEqual({ dense: 0 });

    for (const item of result.context) {
      expect(result.hits.map((hit) => hit.citation.chunkId)).toContain(item.citation.chunkId);
      const hit = result.hits.find((entry) => entry.citation.chunkId === item.citation.chunkId);
      expect(item.rank).toBe(hit?.rank);
    }

    expect(embedder.calls).toEqual([{ texts: ["alpha"] }]);
    expect(vectorStore.calls.search).toHaveLength(1);
    expect(vectorStore.calls.search[0]?.topK).toBe(40);
    expect(vectorStore.calls.search[0]?.vector).toEqual([1, 0, 0, 0]);
    expect(vectorStore.calls.search[0]?.filters).toBeUndefined();
  });

  it("uses defaultTopK and caps hits while keeping context ranks from hits", async () => {
    const { doc1Chunks } = await seedReadyIndex();
    const defaultPipeline = makePipeline({ defaultTopK: 2 });
    const limited = await defaultPipeline.search("alpha");

    expect(limited.hits.map((hit) => hit.citation.chunkId)).toEqual([
      doc1Chunks[0]?.id,
      doc1Chunks[1]?.id,
    ]);
    expect(limited.context.map((item) => item.rank)).toEqual([1, 2]);
    expect(vectorStore.calls.search[0]?.topK).toBe(40);

    vectorStore.resetCalls();
    embedder.resetCalls();
    const larger = await pipeline.search("alpha", { topK: 50 });
    expect(larger.hits).toHaveLength(3);
    expect(vectorStore.calls.search[0]?.topK).toBe(50);
  });

  it("truncates context with maxContextChars while leaving hits intact", async () => {
    await seedReadyIndex();
    const result = await pipeline.search("alpha", { topK: 5, maxContextChars: 12 });

    expect(result.hits).toHaveLength(3);
    expect(result.hits[0]?.content).toBe("Alpha apples are tasty.");
    expect(result.context).toHaveLength(1);
    expect(result.context[0]?.content).toBe("Alpha apples");
    expect(result.context[0]?.rank).toBe(1);
    expect(result.context[0]?.citation.chunkId).toBe(result.hits[0]?.citation.chunkId);
  });

  it("routes URL queries through the exact lexical channel with weight 1.2", async () => {
    const doc = makeDocument("doc-cccccccccccccccc", "Spec Sheet");
    const chunk = makeChunk(doc.id, 0, "See https://example.com/spec for details.", {
      embeddingText: "alpha",
      pageStart: 3,
      pageEnd: 4,
      sectionPath: ["Links"],
      blockIds: ["b-link"],
    });
    await commitDoc(doc, [chunk]);
    vectorStore.resetCalls();
    embedder.resetCalls();

    const query = "https://example.com/spec";
    const result = await pipeline.search(query);

    expect(result.query).toBe(query);
    expect(result.hits).toHaveLength(1);
    const hit = result.hits[0];
    if (hit === undefined) throw new Error("expected hit");
    expect(hit.citation.chunkId).toBe(chunk.id);
    expect(hit.citation.locator.pages).toEqual([3, 4]);
    expect(hit.scores?.channels?.exact_lexical).toBeGreaterThan(0);
    expect(hit.scores?.channels?.dense).toBe(0);
    expect(hit.scores?.channels?.lexical).toBeGreaterThan(0);
    expect(hit.scores?.fused).toBeCloseTo((1 + 1 + 1.2) / 61, 12);
  });

  it("overlaps independent lexical work with the in-flight embedding request", async () => {
    await seedReadyIndex();
    const observed: string[] = [];
    let notifyLexical!: () => void;
    const lexicalSeen = new Promise<void>((resolve) => {
      notifyLexical = resolve;
    });
    class GatedLexical extends LexicalIndex {
      override search(
        ...args: Parameters<LexicalIndex["search"]>
      ): ReturnType<LexicalIndex["search"]> {
        observed.push("lexical");
        notifyLexical();
        return super.search(...args);
      }
    }
    const gatedEmbedder = {
      async embed(texts: string[]): Promise<number[][]> {
        observed.push("embed:start");
        await new Promise<void>((resolve, reject) => {
          const timer = setTimeout(
            () => reject(new Error("lexical did not overlap embedding")),
            1000,
          );
          void lexicalSeen.then(() => {
            clearTimeout(timer);
            resolve();
          });
        });
        observed.push("embed:done");
        return texts.map(keywordVector);
      },
    };
    const observingVectorStore = {
      name: vectorStore.name,
      collection: vectorStore.collection,
      ensureCollection: vectorStore.ensureCollection.bind(vectorStore),
      upsert: vectorStore.upsert.bind(vectorStore),
      search: async (query: Parameters<FakeVectorStore["search"]>[0]) => {
        observed.push("dense");
        return await vectorStore.search(query);
      },
      delete: vectorStore.delete.bind(vectorStore),
      count: async () => {
        observed.push("count");
        return await vectorStore.count();
      },
      close: vectorStore.close.bind(vectorStore),
    };
    const overlapPipeline = makePipeline({
      lexical: new GatedLexical(db, { stopwords: new Set(["the"]) }),
      embedder: gatedEmbedder,
      vectorStore: observingVectorStore,
    });

    const result = await overlapPipeline.search("alpha");

    expect(result.hits.length).toBeGreaterThan(0);
    expect(observed).toEqual(["count", "embed:start", "lexical", "embed:done", "dense"]);
  });

  it("propagates synchronous lexical errors without leaking an embedding rejection", async () => {
    await seedReadyIndex();
    class FailingLexical extends LexicalIndex {
      override search(): ReturnType<LexicalIndex["search"]> {
        throw new StorageError("lexical failed", { code: "sqlite_error" });
      }
    }
    let unhandled: unknown = null;
    const onUnhandled = (reason: unknown): void => {
      unhandled = reason;
    };
    process.on("unhandledRejection", onUnhandled);
    let markSettled!: () => void;
    const embedSettled = new Promise<void>((resolve) => {
      markSettled = resolve;
    });
    const failingEmbedder = {
      embed: (): Promise<number[][]> =>
        Promise.resolve().then(() => {
          try {
            throw new EmbeddingError("embed failed after lexical", {
              code: "invalid_response",
            });
          } finally {
            markSettled();
          }
        }),
    };
    try {
      await expectRejection(
        makePipeline({
          lexical: new FailingLexical(db),
          embedder: failingEmbedder,
        }).search("alpha"),
        StorageError,
        "sqlite_error",
      );
      await embedSettled;
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(unhandled).toBeNull();
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });

  it("does not award exact channel credit to chunks sharing only separated tokens", async () => {
    const doc = makeDocument("doc-eeeeexact00000", "Exact URL");
    const exact = makeChunk(doc.id, 0, "See https://example.com/spec for details.", {
      embeddingText: "alpha",
    });
    const decoy = makeChunk(doc.id, 1, "https example and com spec are scattered.", {
      embeddingText: "alpha",
    });
    await commitDoc(doc, [exact, decoy]);
    vectorStore.resetCalls();
    embedder.resetCalls();

    const result = await pipeline.search("https://example.com/spec");

    const exactHit = result.hits.find((hit) => hit.citation.chunkId === exact.id);
    const decoyHit = result.hits.find((hit) => hit.citation.chunkId === decoy.id);
    expect(exactHit?.scores?.channels?.exact_lexical).toBeGreaterThan(0);
    expect(decoyHit?.scores?.channels?.exact_lexical).toBeUndefined();
  });

  it("routes separated codes and cue+compact codes through the exact channel", async () => {
    const doc = makeDocument("doc-dddddddddddddddd", "Codes");
    const chunk = makeChunk(doc.id, 0, "Ticket INC-2024-01 and code X9Y8Z7 are open.", {
      embeddingText: "alpha",
      pageStart: 1,
      pageEnd: 1,
    });
    await commitDoc(doc, [chunk]);
    vectorStore.resetCalls();
    embedder.resetCalls();

    const codeResult = await pipeline.search("INC-2024-01");
    expect(codeResult.hits[0]?.scores?.channels?.exact_lexical).toBeGreaterThan(0);
    expect(codeResult.hits[0]?.citation.chunkId).toBe(chunk.id);

    vectorStore.resetCalls();
    embedder.resetCalls();
    const cueResult = await pipeline.search("error code X9Y8Z7");
    expect(cueResult.hits[0]?.scores?.channels?.exact_lexical).toBeGreaterThan(0);
    expect(cueResult.hits[0]?.citation.chunkId).toBe(chunk.id);
  });

  it("applies documentIds, pages, chunkTypes, and excludeChunkTypes filters to all channels", async () => {
    const { doc2, doc1Chunks, doc2Chunks } = await seedReadyIndex();

    const byDocument = await pipeline.search("alpha", {
      filters: { documentIds: [doc2.id] },
    });
    expect(byDocument.hits.map((hit) => hit.citation.chunkId)).toEqual([doc2Chunks[0]?.id]);
    expect(vectorStore.calls.search[0]?.filters).toEqual({ documentIds: [doc2.id] });

    vectorStore.resetCalls();
    embedder.resetCalls();
    const byPages = await pipeline.search("alpha", { filters: { pages: [2] } });
    expect(byPages.hits.map((hit) => hit.citation.chunkId)).toEqual([
      doc1Chunks[1]?.id,
      doc2Chunks[0]?.id,
    ]);
    for (const hit of byPages.hits) {
      expect(hit.citation.locator.pages).toContain(2);
    }
    expect(vectorStore.calls.search[0]?.filters).toEqual({ pages: [2] });

    const mixedDoc = makeDocument("doc-eeeeeeeeeeeeeeee", "Mixed Types");
    const textChunk = makeChunk(mixedDoc.id, 0, "Alpha text chunk.", {
      embeddingText: "alpha",
    });
    const tableChunk = makeChunk(mixedDoc.id, 1, "Alpha table chunk.", {
      embeddingText: "alpha",
      chunkType: "table_row" as unknown as Chunk["chunkType"],
    });
    await commitDoc(mixedDoc, [textChunk, tableChunk]);
    vectorStore.resetCalls();
    embedder.resetCalls();

    const onlyTable = await pipeline.search("alpha", {
      filters: { chunkTypes: ["table_row"] },
    });
    expect(onlyTable.hits.map((hit) => hit.citation.chunkId)).toEqual([tableChunk.id]);
    expect(onlyTable.hits[0]?.chunkType).toBe("table_row");
    expect(vectorStore.calls.search[0]?.filters).toEqual({ chunkTypes: ["table_row"] });

    vectorStore.resetCalls();
    embedder.resetCalls();
    const withoutTable = await pipeline.search("alpha", {
      filters: { excludeChunkTypes: ["table_row"] },
    });
    expect(withoutTable.hits.map((hit) => hit.citation.chunkId)).not.toContain(tableChunk.id);
    expect(withoutTable.hits.map((hit) => hit.citation.chunkId)).toContain(textChunk.id);
    expect(vectorStore.calls.search[0]?.filters).toEqual({ excludeChunkTypes: ["table_row"] });
  });

  it("returns empty hits/context with indexVersion when filters match nothing, without embedding", async () => {
    await seedReadyIndex();
    const manifest = store.getManifest();
    if (manifest === null) throw new Error("expected manifest");

    const result = await pipeline.search("  alpha  ", {
      filters: { documentIds: ["doc-missing"] },
    });
    expect(result).toEqual({
      contractVersion: "2",
      query: "alpha",
      indexVersion: manifest.indexVersion,
      hits: [],
      context: [],
    });
    expect(embedder.calls).toEqual([]);
    expect(vectorStore.calls.search).toEqual([]);
    expect(vectorStore.calls.count).toBe(1);
  });

  it("validates arguments before any embedder or vector calls", async () => {
    const cases: Array<[string, SearchOptions | undefined]> = [
      ["", undefined],
      ["   ", undefined],
      ["alpha", { topK: 0 }],
      ["alpha", { topK: -1 }],
      ["alpha", { topK: 1.5 }],
      ["alpha", { topK: 101 }],
      ["alpha", { topK: Number.NaN }],
      ["alpha", { maxContextChars: 0 }],
      ["alpha", { maxContextChars: -1 }],
      ["alpha", { maxContextChars: 2.5 }],
      ["alpha", { maxContextChars: Number.NaN }],
      ["alpha", { filters: null as unknown as SearchOptions["filters"] }],
      ["alpha", { filters: [] as unknown as SearchOptions["filters"] }],
      ["alpha", { filters: { unknown: [] } as unknown as SearchOptions["filters"] }],
      ["alpha", { filters: { documentIds: "doc" } as unknown as SearchOptions["filters"] }],
      ["alpha", { filters: { documentIds: [1] } as unknown as SearchOptions["filters"] }],
      ["alpha", { filters: { pages: [0] } as unknown as SearchOptions["filters"] }],
      ["alpha", { filters: { pages: [-1] } as unknown as SearchOptions["filters"] }],
      ["alpha", { filters: { pages: [1.5] } as unknown as SearchOptions["filters"] }],
      ["alpha", { filters: { pages: ["1"] } as unknown as SearchOptions["filters"] }],
      ["alpha", { filters: { chunkTypes: [1] } as unknown as SearchOptions["filters"] }],
      ["alpha", { filters: { excludeChunkTypes: [null] } as unknown as SearchOptions["filters"] }],
    ];

    for (const [query, options] of cases) {
      await expectRejection(
        pipeline.search(query, options),
        InvalidArgumentError,
        "invalid_argument",
      );
    }
    await expectRejection(
      pipeline.search(null as unknown as string),
      InvalidArgumentError,
      "invalid_argument",
    );
    expect(embedder.calls).toEqual([]);
    expect(vectorStore.calls.count).toBe(0);
    expect(vectorStore.calls.search).toEqual([]);
    expect(vectorStore.calls.upsert).toEqual([]);
  });

  it("throws IndexNotReadyError index_missing when manifest is absent or chunks are empty", async () => {
    await expectRejection(pipeline.search("alpha"), IndexNotReadyError, "index_missing");
    expect(embedder.calls).toEqual([]);
    expect(vectorStore.calls.count).toBe(0);

    const doc = makeDocument("doc-ffffffffffffffff", "Empty");
    await commitDoc(doc, []);
    vectorStore.resetCalls();
    embedder.resetCalls();
    await expectRejection(pipeline.search("alpha"), IndexNotReadyError, "index_missing");
    expect(embedder.calls).toEqual([]);
    expect(vectorStore.calls.count).toBe(0);
  });

  it("throws IndexNotReadyError index_stale for stale chunk, corpus, or dense text hashes", async () => {
    const { doc1Chunks } = await seedReadyIndex();
    db.prepare("UPDATE chunks SET content_hash = ? WHERE id = ?").run(
      "tampered-hash",
      doc1Chunks[0]?.id,
    );
    await expectRejection(pipeline.search("alpha"), IndexNotReadyError, "index_stale");
    expect(embedder.calls).toEqual([]);
    expect(vectorStore.calls.count).toBe(0);

    // Restore the canonical hash so only dense text hash drift remains.
    const originalHash = doc1Chunks[0]?.contentHash;
    if (originalHash === undefined) throw new Error("expected chunk");
    db.prepare("UPDATE chunks SET content_hash = ?, embedding_text = ? WHERE id = ?").run(
      originalHash,
      "changed embedding text",
      doc1Chunks[0]?.id,
    );
    vectorStore.resetCalls();
    embedder.resetCalls();
    await expectRejection(pipeline.search("alpha"), IndexNotReadyError, "index_stale");
    expect(embedder.calls).toEqual([]);
  });

  it("throws IndexNotReadyError index_stale for configuration and manifest count mismatches", async () => {
    await seedReadyIndex();

    await expectRejection(
      makePipeline({ embeddingModel: "other-model" }).search("alpha"),
      IndexNotReadyError,
      "index_stale",
    );
    await expectRejection(
      makePipeline({ embeddingNormalize: false }).search("alpha"),
      IndexNotReadyError,
      "index_stale",
    );
    await expectRejection(
      makePipeline({ chunkingHash: "other-chunking" }).search("alpha"),
      IndexNotReadyError,
      "index_stale",
    );

    const manifest = store.getManifest();
    if (manifest === null) throw new Error("expected manifest");
    store.setManifest({
      ...manifest,
      counts: { ...manifest.counts, chunks: manifest.counts.chunks + 1 },
    });
    embedder.resetCalls();
    vectorStore.resetCalls();
    await expectRejection(pipeline.search("alpha"), IndexNotReadyError, "index_stale");
    expect(embedder.calls).toEqual([]);
    expect(vectorStore.calls.count).toBe(0);
  });

  it("throws IndexNotReadyError projection_missing when lexical FTS rows are stale", async () => {
    await seedReadyIndex();
    db.prepare("DELETE FROM chunks_fts_word").run();
    await expectRejection(pipeline.search("alpha"), IndexNotReadyError, "projection_missing");
    expect(embedder.calls).toEqual([]);
    expect(vectorStore.calls.count).toBe(0);
  });

  it("throws IndexNotReadyError index_stale when a vector hit references a missing canonical chunk", async () => {
    await seedReadyIndex();
    const chunkCount = store.counts().chunks;
    vectorStore.clear();
    await vectorStore.upsert(
      Array.from({ length: chunkCount }, (_, index) => {
        const chunkId = `c-orphan-0000${index}`;
        const vectorHash = `orphan-hash-${index}`;
        return {
          documentId: "doc-missing",
          chunkId,
          vectorHash,
          vector: [1, 0, 0, 0],
          payload: {
            documentId: "doc-missing",
            chunkId,
            vectorHash,
            chunkType: "text",
            pages: [1],
            chunkIndex: index,
            sectionPath: [],
            blockIds: [],
            tableId: null,
            rowIndex: null,
            cellIds: [],
            headerPath: [],
            unit: "",
          },
        };
      }),
    );
    await expectRejection(pipeline.search("alpha"), IndexNotReadyError, "index_stale");
  });

  it("ignores dense hits whose vectorHash does not match canonical evidence", async () => {
    const { doc1Chunks } = await seedReadyIndex();
    const chunkCount = store.counts().chunks;
    const allChunks = store.getChunks();
    vectorStore.clear();
    await vectorStore.upsert(
      allChunks.map((chunk, index) => ({
        documentId: chunk.documentId,
        chunkId: chunk.id,
        vectorHash: `stale-hash-${index}`,
        vector: [1, 0, 0, 0],
        payload: {
          documentId: chunk.documentId,
          chunkId: chunk.id,
          vectorHash: `stale-hash-${index}`,
          chunkType: chunk.chunkType,
          pages: [chunk.pageStart],
          chunkIndex: chunk.chunkIndex,
          sectionPath: [...chunk.sectionPath],
          blockIds: [...chunk.blockIds],
          tableId: null,
          rowIndex: null,
          cellIds: [],
          headerPath: [],
          unit: "",
        },
      })),
    );
    expect(vectorStore.calls.search).toHaveLength(0);
    const result = await pipeline.search("alpha", { topK: chunkCount });
    expect(result.hits.length).toBeGreaterThan(0);
    expect(result.hits.map((hit) => hit.citation.chunkId)).toContain(doc1Chunks[0]?.id);
    expect(result.hits.every((hit) => hit.scores?.channels?.dense === undefined)).toBe(true);
  });

  it("throws IndexNotReadyError vector_count_mismatch when vector store count differs", async () => {
    await seedReadyIndex();
    await vectorStore.upsert([
      {
        documentId: "doc-extra",
        chunkId: "c-extra",
        vectorHash: "unknown-hash",
        vector: [0, 0, 0, 1],
        payload: {
          documentId: "doc-extra",
          chunkId: "c-extra",
          vectorHash: "unknown-hash",
          chunkType: "text",
          pages: [1],
          chunkIndex: 0,
          sectionPath: [],
          blockIds: [],
          tableId: null,
          rowIndex: null,
          cellIds: [],
          headerPath: [],
          unit: "",
        },
      },
    ]);
    vectorStore.resetCalls();
    embedder.resetCalls();

    await expectRejection(pipeline.search("alpha"), IndexNotReadyError, "vector_count_mismatch");
    expect(embedder.calls).toEqual([]);
    expect(vectorStore.calls.count).toBe(1);
    expect(vectorStore.calls.search).toEqual([]);
  });

  it("throws IndexNotReadyError embedding_dimension_mismatch for wrong dimension", async () => {
    await seedReadyIndex();
    embedder.response = () => [[1, 2]];
    await expectRejection(
      pipeline.search("alpha"),
      IndexNotReadyError,
      "embedding_dimension_mismatch",
    );
    expect(embedder.calls).toHaveLength(1);
    expect(vectorStore.calls.search).toEqual([]);
  });

  it("throws EmbeddingError invalid_response for malformed embedder output and propagates embedder errors", async () => {
    await seedReadyIndex();
    const invalidResponses: Array<() => unknown> = [
      () => [],
      () => [
        [1, 2, 3, 4],
        [5, 6, 7, 8],
      ],
      () => [[1, "x", 3, 4]],
      () => [[1, Number.NaN, 3, 4]],
      () => [[1, 2, 3, 4, 5]],
    ];
    // The last response has the wrong dimension and must be checked separately below.
    for (const response of invalidResponses.slice(0, 4)) {
      embedder.response = response as unknown as FakeEmbedder["response"];
      vectorStore.resetCalls();
      embedder.resetCalls();
      await expectRejection(pipeline.search("alpha"), EmbeddingError, "invalid_response");
      expect(vectorStore.calls.search).toEqual([]);
    }

    const wrongDimension = invalidResponses[4];
    if (wrongDimension !== undefined) {
      embedder.response = wrongDimension as unknown as FakeEmbedder["response"];
      vectorStore.resetCalls();
      embedder.resetCalls();
      await expectRejection(
        pipeline.search("alpha"),
        IndexNotReadyError,
        "embedding_dimension_mismatch",
      );
    }

    const thrown = new EmbeddingError("endpoint unavailable", {
      code: "network_error",
      retryable: true,
    });
    embedder.response = null;
    embedder.error = thrown;
    vectorStore.resetCalls();
    embedder.resetCalls();
    const caught = await expectRejection(pipeline.search("alpha"), EmbeddingError, "network_error");
    expect(caught).toBe(thrown);
    expect(vectorStore.calls.search).toEqual([]);
  });

  it("propagates VectorStoreError from count and search", async () => {
    await seedReadyIndex();
    const countError = new VectorStoreError("vector store unavailable", {
      code: "unavailable",
      retryable: true,
    });
    vectorStore.countError = countError;
    const caughtCount = await expectRejection(
      pipeline.search("alpha"),
      VectorStoreError,
      "unavailable",
    );
    expect(caughtCount).toBe(countError);
    expect(caughtCount).toMatchObject({ retryable: true });
    expect(embedder.calls).toEqual([]);
    expect(vectorStore.calls.count).toBe(1);

    vectorStore.countError = null;
    const searchError = new VectorStoreError("vector search failed", {
      code: "operation_failed",
      retryable: false,
    });
    vectorStore.searchError = searchError;
    vectorStore.resetCalls();
    embedder.resetCalls();
    const caughtSearch = await expectRejection(
      pipeline.search("alpha"),
      VectorStoreError,
      "operation_failed",
    );
    expect(caughtSearch).toBe(searchError);
    expect(embedder.calls).toHaveLength(1);
    expect(vectorStore.calls.search).toHaveLength(1);
  });
});
