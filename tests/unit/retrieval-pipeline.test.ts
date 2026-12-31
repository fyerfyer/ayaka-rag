import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PROJECTION_CONFIG } from "../../src/config/index.js";
import {
  EmbeddingError,
  IndexNotReadyError,
  InvalidArgumentError,
  RerankError,
  StorageError,
  VectorStoreError,
} from "../../src/errors.js";
import { LexicalIndex } from "../../src/indexing/lexical.js";
import type { VectorRecord } from "../../src/indexing/vectorstores/types.js";
import {
  type Chunk,
  type ChunkType,
  type Document,
  makeChunkContentHash,
  makeChunkId,
  type SearchOptions,
  sha256Hex,
} from "../../src/models.js";
import { loadLanguageResource } from "../../src/resources.js";
import { matchesChunkFilters } from "../../src/retrieval/filters.js";
import { RetrievalPipeline, type RetrievalPipelineOptions } from "../../src/retrieval/pipeline.js";
import type { RerankClient } from "../../src/retrieval/rerank.js";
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
    expect(result.contractVersion).toBe("4");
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
          version: 1,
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
      version: 1,
    });
    expect(third.citation.source).not.toHaveProperty("parserVersion");
    expect(third.scores?.fused).toBeCloseTo(1 / 63, 12);
    expect(third.scores?.channels).toEqual({ dense: 0 });

    for (const item of result.context) {
      expect(result.hits.map((hit) => hit.citation.chunkId)).toContain(item.citation.chunkId);
      const hit = result.hits.find((entry) => entry.citation.chunkId === item.citation.chunkId);
      expect(item.rank).toBe(hit?.rank);
    }

    expect(embedder.calls).toEqual([{ kind: "query", texts: ["alpha"] }]);
    expect(vectorStore.calls.search).toHaveLength(1);
    expect(vectorStore.calls.search[0]?.topK).toBe(64);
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
    expect(vectorStore.calls.search[0]?.topK).toBe(64);

    vectorStore.resetCalls();
    embedder.resetCalls();
    const larger = await pipeline.search("alpha", { topK: 50 });
    expect(larger.hits).toHaveLength(3);
    expect(vectorStore.calls.search[0]?.topK).toBe(64);

    vectorStore.resetCalls();
    embedder.resetCalls();
    const aboveFloor = await pipeline.search("alpha", { topK: 70 });
    expect(aboveFloor.hits).toHaveLength(3);
    expect(vectorStore.calls.search[0]?.topK).toBe(70);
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
    expect(result.context[0]?.truncated).toBe(true);
    expect(result.hits[0]).not.toHaveProperty("truncated");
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
      async embedQuery(text: string): Promise<number[]> {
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
        return keywordVector(text);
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
      embedQuery: (): Promise<number[]> =>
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

  it("matches structured identifier variants through compact exact tokens and filename context", async () => {
    const doc = makeDocument("doc-format0000000", "标准文档", {
      filename: "20260615-YDT1258.3-2009-室内光缆.pdf",
      sourcePath: "/knowledge/cable/20260615-YDT1258.3-2009-室内光缆.pdf",
    });
    const scope = makeChunk(doc.id, 0, "本部分适用于房屋布线用光缆。", {
      embeddingText: "alpha",
    });
    const cover = makeChunk(doc.id, 1, "YD/T 1258.3—2009 封面", { embeddingText: "alpha" });
    await commitDoc(doc, [scope, cover]);

    const result = await pipeline.search("YD/T 1258.3—2009 的适用范围");
    const scopeHit = result.hits.find((hit) => hit.citation.chunkId === scope.id);
    const coverHit = result.hits.find((hit) => hit.citation.chunkId === cover.id);
    expect(scopeHit).toBeDefined();
    expect(coverHit?.scores?.channels?.exact_lexical).toBeGreaterThan(0);
  });

  it("uses injected language identifier cues for Chinese compact-code exact search", async () => {
    const doc = makeDocument("doc-zhcue000000000", "中文单据");
    const chunk = makeChunk(doc.id, 0, "订单号 ABC1234 已创建。", {
      embeddingText: "alpha",
    });
    await commitDoc(doc, [chunk]);
    const zh = loadLanguageResource("zh");

    const byLanguage = makePipeline({ languageResource: zh });
    vectorStore.resetCalls();
    embedder.resetCalls();
    const positive = await byLanguage.search("订单号 ABC1234");
    expect(positive.hits[0]?.citation.chunkId).toBe(chunk.id);
    expect(positive.hits[0]?.scores?.channels?.exact_lexical).toBeGreaterThan(0);

    const negative = await byLanguage.search("请介绍 ABC1234");
    expect(negative.hits.every((hit) => hit.scores?.channels?.exact_lexical === undefined)).toBe(
      true,
    );

    const byCues = makePipeline({ identifierCues: zh.identifierCues });
    vectorStore.resetCalls();
    const cueResult = await byCues.search("工单号 ABC1234");
    expect(cueResult.hits[0]?.citation.chunkId).toBe(chunk.id);
    expect(cueResult.hits[0]?.scores?.channels?.exact_lexical).toBeGreaterThan(0);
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
      contractVersion: "4",
      query: "alpha",
      indexVersion: manifest.indexVersion,
      hits: [],
      context: [],
    });
    expect(embedder.calls).toEqual([]);
    expect(vectorStore.calls.search).toEqual([]);
    expect(vectorStore.calls.count).toBe(1);
  });

  it("applies metadata filters across lexical, exact, dense, and neighbor channels", async () => {
    const doc1 = makeDocument("doc-meta0001aaaaaaaa", "Acme Public", {
      userMetadata: { tenant: "acme", public: true, tier: 1 },
    });
    const doc2 = makeDocument("doc-meta0002aaaaaaaa", "Acme Private", {
      userMetadata: { tenant: "acme", public: false, tier: 2 },
    });
    const doc3 = makeDocument("doc-meta0003aaaaaaaa", "Other Public", {
      userMetadata: { tenant: "other", public: true, tier: 1 },
    });
    const chunk1 = makeChunk(doc1.id, 0, "Alpha apples acme public ticket INC-2024-01.", {
      embeddingText: "alpha",
      pageStart: 1,
      pageEnd: 1,
      sectionPath: ["Main"],
    });
    const chunk2 = makeChunk(doc2.id, 0, "Alpha apples acme private.", {
      embeddingText: "alpha",
      pageStart: 1,
      pageEnd: 1,
      sectionPath: ["Main"],
    });
    const chunk3 = makeChunk(doc3.id, 0, "Alpha apples other public ticket INC-2024-01.", {
      embeddingText: "alpha",
      pageStart: 1,
      pageEnd: 1,
      sectionPath: ["Main"],
    });
    await commitDoc(doc1, [chunk1]);
    await commitDoc(doc2, [chunk2]);
    await commitDoc(doc3, [chunk3]);
    vectorStore.resetCalls();
    embedder.resetCalls();

    const tenantMatch = await pipeline.search("alpha", {
      filters: { metadata: { tenant: "acme" } },
    });
    expect([...new Set(tenantMatch.hits.map((hit) => hit.citation.documentId))].sort()).toEqual(
      [doc1.id, doc2.id].sort(),
    );
    expect(tenantMatch.hits.every((hit) => hit.citation.documentId !== doc3.id)).toBe(true);
    expect(tenantMatch.hits.every((hit) => (hit.scores?.channels?.lexical ?? 0) > 0)).toBe(true);
    expect(tenantMatch.hits.every((hit) => hit.scores?.channels?.dense !== undefined)).toBe(true);
    expect(vectorStore.calls.search[0]?.filters).toEqual({
      documentIds: [doc1.id, doc2.id].sort(),
    });
    expect(vectorStore.calls.search[0]?.filters).not.toHaveProperty("metadata");

    vectorStore.resetCalls();
    embedder.resetCalls();
    const exactFiltered = await pipeline.search("INC-2024-01", {
      filters: { metadata: { tenant: "acme" } },
    });
    const exactDocumentIds = new Set(exactFiltered.hits.map((hit) => hit.citation.documentId));
    expect(exactDocumentIds.has(doc1.id)).toBe(true);
    expect(exactDocumentIds.has(doc2.id)).toBe(true);
    expect(exactDocumentIds.has(doc3.id)).toBe(false);
    const exactHit = exactFiltered.hits.find((hit) => hit.citation.documentId === doc1.id);
    expect(exactHit?.scores?.channels?.exact_lexical).toBeGreaterThan(0);
    expect(exactFiltered.hits.find((hit) => hit.citation.documentId === doc3.id)).toBeUndefined();
    expect(vectorStore.calls.search[0]?.filters).toEqual({
      documentIds: [doc1.id, doc2.id].sort(),
    });

    vectorStore.resetCalls();
    embedder.resetCalls();
    const booleanNumberMatch = await pipeline.search("alpha", {
      filters: { metadata: { public: false, tier: 2 } },
    });
    expect(booleanNumberMatch.hits.map((hit) => hit.citation.documentId)).toEqual([doc2.id]);
    expect(vectorStore.calls.search[0]?.filters).toEqual({ documentIds: [doc2.id] });

    vectorStore.resetCalls();
    embedder.resetCalls();
    const combined = await pipeline.search("alpha", {
      filters: {
        metadata: { tenant: "acme" },
        documentIds: [doc2.id],
        pages: [1],
        chunkTypes: ["text"],
        excludeChunkTypes: ["table_row"],
      },
    });
    expect(combined.hits.map((hit) => hit.citation.documentId)).toEqual([doc2.id]);
    expect(vectorStore.calls.search[0]?.filters).toEqual({
      documentIds: [doc2.id],
      pages: [1],
      chunkTypes: ["text"],
      excludeChunkTypes: ["table_row"],
    });

    vectorStore.resetCalls();
    embedder.resetCalls();
    const events: Array<Record<string, unknown>> = [];
    const noMatch = await pipeline.search("alpha", {
      filters: { metadata: { tenant: "missing" } },
      onTrace: (event) => events.push({ ...event }),
    });
    expect(noMatch.hits).toEqual([]);
    expect(noMatch.context).toEqual([]);
    expect(embedder.calls).toEqual([]);
    expect(vectorStore.calls.search).toEqual([]);
    expect(
      events.filter((event) => event.status === "skipped").map((event) => event.stage),
    ).toEqual(expect.arrayContaining(["embed", "lexical", "dense", "fusion", "rerank", "context"]));
    expect(
      events.filter((event) => event.stage !== "index_check" && event.stage !== "rerank"),
    ).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ status: "skipped", code: "empty_filters" }),
      ]),
    );

    vectorStore.resetCalls();
    embedder.resetCalls();
    const typeMismatch = await pipeline.search("alpha", {
      filters: { metadata: { public: "true" } },
    });
    expect(typeMismatch.hits).toEqual([]);
    expect(embedder.calls).toEqual([]);

    const neighborDoc = makeDocument("doc-meta-neighbor01", "Meta Neighbors", {
      userMetadata: { tenant: "neighbor" },
    });
    const before = makeChunk(neighborDoc.id, 0, "context neighbor before", {
      embeddingText: "neighbor-alpha",
      pageStart: 1,
      pageEnd: 1,
      sectionPath: ["Main"],
    });
    const middle = makeChunk(neighborDoc.id, 1, "Alpha middle anchor content.", {
      embeddingText: "alpha",
      pageStart: 1,
      pageEnd: 1,
      sectionPath: ["Main"],
    });
    const after = makeChunk(neighborDoc.id, 2, "context neighbor after", {
      embeddingText: "neighbor-alpha",
      pageStart: 1,
      pageEnd: 1,
      sectionPath: ["Main"],
    });
    await commitDoc(neighborDoc, [before, middle, after]);
    vectorStore.resetCalls();
    embedder.resetCalls();
    const neighborResult = await pipeline.search("alpha", {
      topK: 1,
      filters: { metadata: { tenant: "neighbor" } },
    });
    expect(neighborResult.hits.map((hit) => hit.citation.chunkId)).toEqual([middle.id]);
    expect(neighborResult.context.map((item) => item.citation.chunkId)).toEqual([
      middle.id,
      before.id,
      after.id,
    ]);
    expect(
      neighborResult.context.every((item) => item.citation.documentId === neighborDoc.id),
    ).toBe(true);
    expect(vectorStore.calls.search[0]?.filters).toEqual({ documentIds: [neighborDoc.id] });

    vectorStore.resetCalls();
    embedder.resetCalls();
    const emptyIntersection = await pipeline.search("alpha", {
      filters: { metadata: { tenant: "neighbor" }, documentIds: [doc1.id] },
    });
    expect(emptyIntersection.hits).toEqual([]);
    expect(embedder.calls).toEqual([]);
    expect(vectorStore.calls.search).toEqual([]);

    const filterableChunk = {
      documentId: "doc-filterable",
      chunkType: "text" as const,
      pageStart: 1,
      pageEnd: 1,
    };
    expect(matchesChunkFilters(filterableChunk, { metadata: { tenant: "x" } })).toBe(false);
    expect(
      matchesChunkFilters(filterableChunk, { metadata: { tenant: "x" } }, new Set(["doc-other"])),
    ).toBe(false);
    expect(
      matchesChunkFilters(
        filterableChunk,
        { metadata: { tenant: "x" }, pages: [2] },
        new Set(["doc-filterable"]),
      ),
    ).toBe(false);
    expect(
      matchesChunkFilters(
        filterableChunk,
        { metadata: { tenant: "x" } },
        new Set(["doc-filterable"]),
      ),
    ).toBe(true);
  });

  it("caps same-table table_row hits without rerank", async () => {
    const document = makeDocument("doc-tablecapnorank1", "Table Cap No Rerank");
    const rows = [1, 2, 3, 4].map((rowIndex) =>
      makeChunk(document.id, rowIndex - 1, `alpha table row ${rowIndex}`, {
        embeddingText: "alpha",
        chunkType: "table_row",
        tableId: "t-cap",
        rowIndex,
        cellIds: [`cell-${rowIndex}`],
      }),
    );
    const anchor = makeChunk(document.id, 4, "alpha text anchor", {
      embeddingText: "alpha",
    });
    await commitDoc(document, [...rows, anchor]);

    const result = await pipeline.search("alpha", { topK: 3 });
    expect(result.hits.map((hit) => hit.citation.chunkId)).toEqual([
      rows[0]?.id,
      rows[1]?.id,
      anchor.id,
    ]);
    expect(result.hits.filter((hit) => hit.chunkType === "table_row")).toHaveLength(2);
  });

  it("expands immediate previous-section text neighbors and excludes next-section boundaries", async () => {
    const document = makeDocument("doc-crosssection01", "Cross Section");
    const scope = makeChunk(document.id, 0, "General applicability statement for scopes.", {
      embeddingText: "other",
      sectionPath: ["Standard", "1 Scope"],
    });
    const anchor = makeChunk(document.id, 1, "alpha reference anchor for testing.", {
      embeddingText: "alpha",
      sectionPath: ["Standard", "2 References"],
    });
    const nextSection = makeChunk(document.id, 2, "Next section content that is long enough.", {
      embeddingText: "other",
      sectionPath: ["Standard", "3 Citations"],
    });
    await commitDoc(document, [scope, anchor, nextSection]);

    const result = await pipeline.search("alpha", { topK: 1 });
    expect(result.hits.map((hit) => hit.citation.chunkId)).toEqual([anchor.id]);
    expect(result.context.map((item) => item.citation.chunkId)).toEqual([anchor.id, scope.id]);
    const neighbor = result.context.find((item) => item.relation !== undefined);
    expect(neighbor?.citation.chunkId).toBe(scope.id);
    expect(neighbor?.relation).toEqual({
      kind: "neighbor_chunk",
      anchorChunkId: anchor.id,
      anchorRank: 1,
    });
    expect(result.context.map((item) => item.citation.chunkId)).not.toContain(nextSection.id);

    const tight = await pipeline.search("alpha", {
      topK: 1,
      maxContextChars: anchor.text.length,
    });
    expect(tight.context.map((item) => item.citation.chunkId)).toEqual([anchor.id]);
  });

  it("keeps same-section text neighbor expansion unchanged", async () => {
    const document = makeDocument("doc-samesection01", "Same Section");
    const previous = makeChunk(document.id, 0, "same section previous text", {
      embeddingText: "other",
      sectionPath: ["Main"],
    });
    const anchor = makeChunk(document.id, 1, "alpha same section anchor", {
      embeddingText: "alpha",
      sectionPath: ["Main"],
    });
    const next = makeChunk(document.id, 2, "same section next text", {
      embeddingText: "other",
      sectionPath: ["Main"],
    });
    await commitDoc(document, [previous, anchor, next]);

    const result = await pipeline.search("alpha", { topK: 1 });
    expect(result.context.map((item) => item.citation.chunkId)).toEqual([
      anchor.id,
      previous.id,
      next.id,
    ]);
    expect(
      result.context
        .filter((item) => item.relation !== undefined)
        .map((item) => item.relation?.kind),
    ).toEqual(["neighbor_chunk", "neighbor_chunk"]);
  });

  it("requires cross-section boundary neighbors to meet the minimum text length", async () => {
    const longDocument = makeDocument("doc-longbound0000001", "Long Boundary");
    const longPrevious = makeChunk(longDocument.id, 0, "12345678901234567890", {
      embeddingText: "other",
      sectionPath: ["Other"],
    });
    const longAnchor = makeChunk(longDocument.id, 1, "alpha long boundary anchor", {
      embeddingText: "alpha",
      sectionPath: ["Main"],
    });
    const shortDocument = makeDocument("doc-shortbound000001", "Short Boundary");
    const shortPrevious = makeChunk(shortDocument.id, 0, "1234567890123456789", {
      embeddingText: "other",
      sectionPath: ["Other"],
    });
    const shortAnchor = makeChunk(shortDocument.id, 1, "alpha short boundary anchor", {
      embeddingText: "alpha",
      sectionPath: ["Main"],
    });
    await commitDoc(longDocument, [longPrevious, longAnchor]);
    await commitDoc(shortDocument, [shortPrevious, shortAnchor]);

    const longResult = await pipeline.search("alpha", {
      topK: 1,
      filters: { documentIds: [longDocument.id] },
    });
    expect(longResult.context.map((item) => item.citation.chunkId)).toEqual([
      longAnchor.id,
      longPrevious.id,
    ]);

    const shortResult = await pipeline.search("alpha", {
      topK: 1,
      filters: { documentIds: [shortDocument.id] },
    });
    expect(shortResult.context.map((item) => item.citation.chunkId)).toEqual([shortAnchor.id]);
  });

  it("does not expand cross-section neighbors across chunk-type boundaries", async () => {
    const imagePreviousDoc = makeDocument("doc-imgprevbound001", "Image Previous");
    const previousImage = makeChunk(
      imagePreviousDoc.id,
      0,
      "previous image caption across section",
      {
        chunkType: "image" as ChunkType,
        embeddingText: "other",
        sectionPath: ["Other"],
      },
    );
    const textAnchor = makeChunk(imagePreviousDoc.id, 1, "alpha text anchor in main", {
      embeddingText: "alpha",
      sectionPath: ["Main"],
    });
    await commitDoc(imagePreviousDoc, [previousImage, textAnchor]);
    const textResult = await pipeline.search("alpha", {
      topK: 1,
      filters: { documentIds: [imagePreviousDoc.id] },
    });
    expect(textResult.hits.map((hit) => hit.citation.chunkId)).toEqual([textAnchor.id]);
    expect(textResult.context.map((item) => item.citation.chunkId)).toEqual([textAnchor.id]);

    const textPreviousDoc = makeDocument("doc-txtprevbound001", "Text Previous");
    const previousText = makeChunk(
      textPreviousDoc.id,
      0,
      "previous text chunk across section boundary",
      { embeddingText: "other", sectionPath: ["Other"] },
    );
    const imageAnchor = makeChunk(textPreviousDoc.id, 1, "alpha image anchor in main", {
      chunkType: "image" as ChunkType,
      embeddingText: "alpha",
      sectionPath: ["Main"],
    });
    await commitDoc(textPreviousDoc, [previousText, imageAnchor]);
    const imageResult = await pipeline.search("alpha", {
      topK: 1,
      filters: { documentIds: [textPreviousDoc.id] },
    });
    expect(imageResult.hits.map((hit) => hit.citation.chunkId)).toEqual([imageAnchor.id]);
    expect(imageResult.context.map((item) => item.citation.chunkId)).toEqual([imageAnchor.id]);
  });

  it("applies filters to cross-section boundary neighbors", async () => {
    const document = makeDocument("doc-boundaryfilter1", "Boundary Filters", {
      userMetadata: { tenant: "acme" },
    });
    const previous = makeChunk(document.id, 0, "previous section neighbor on page two", {
      embeddingText: "other",
      pageStart: 2,
      pageEnd: 2,
      sectionPath: ["Other"],
    });
    const anchor = makeChunk(document.id, 1, "alpha filtered boundary anchor", {
      embeddingText: "alpha",
      pageStart: 1,
      pageEnd: 1,
      sectionPath: ["Main"],
    });
    await commitDoc(document, [previous, anchor]);

    const pageFiltered = await pipeline.search("alpha", {
      topK: 1,
      filters: { pages: [1] },
    });
    expect(pageFiltered.hits.map((hit) => hit.citation.chunkId)).toEqual([anchor.id]);
    expect(pageFiltered.context.map((item) => item.citation.chunkId)).toEqual([anchor.id]);

    const metadataFiltered = await pipeline.search("alpha", {
      topK: 1,
      filters: { metadata: { tenant: "acme" } },
    });
    expect(metadataFiltered.context.map((item) => item.citation.chunkId)).toEqual([
      anchor.id,
      previous.id,
    ]);

    const documentFiltered = await pipeline.search("alpha", {
      topK: 1,
      filters: { documentIds: [document.id] },
    });
    expect(documentFiltered.context.map((item) => item.citation.chunkId)).toEqual([
      anchor.id,
      previous.id,
    ]);
  });

  it("caps neighbors at six total across anchors", async () => {
    const documents = Array.from({ length: 4 }, (_, index) =>
      makeDocument(`doc-n${index}total0000000000`, `Neighbor Total ${index}`),
    );
    for (const [index, document] of documents.entries()) {
      const chunks = [
        makeChunk(document.id, 0, `neighbor before text ${index}`, {
          embeddingText: "other",
          sectionPath: ["S"],
        }),
        makeChunk(document.id, 1, `alpha neighbor anchor ${index}`, {
          embeddingText: "alpha",
          sectionPath: ["S"],
        }),
        makeChunk(document.id, 2, `neighbor after text ${index}`, {
          embeddingText: "other",
          sectionPath: ["S"],
        }),
      ];
      await commitDoc(document, chunks);
    }
    const result = await pipeline.search("alpha", { topK: 4 });
    expect(result.hits).toHaveLength(4);
    expect(result.context.filter((item) => item.relation !== undefined)).toHaveLength(6);
    expect(result.context).toHaveLength(10);
  });

  it("caps context at fourteen chunks for ten hits plus neighbors", async () => {
    const documents = Array.from({ length: 10 }, (_, index) =>
      makeDocument(`doc-c${index}cap00000000000`, `Context Cap ${index}`),
    );
    for (const [index, document] of documents.entries()) {
      const chunks = [
        makeChunk(document.id, 0, `context before neighbor ${index}`, {
          embeddingText: "other",
          sectionPath: ["S"],
        }),
        makeChunk(document.id, 1, `alpha context anchor ${index}`, {
          embeddingText: "alpha",
          sectionPath: ["S"],
        }),
        makeChunk(document.id, 2, `context after neighbor ${index}`, {
          embeddingText: "other",
          sectionPath: ["S"],
        }),
      ];
      await commitDoc(document, chunks);
    }
    const result = await pipeline.search("alpha", { topK: 10 });
    expect(result.hits).toHaveLength(10);
    expect(result.context).toHaveLength(14);
    expect(result.context.filter((item) => item.relation !== undefined)).toHaveLength(4);
  });

  it("adds both scope boundary neighbors for two-section fixtures", async () => {
    const first = makeDocument("doc-g4first00000001", "Standard A");
    const firstScope = makeChunk(first.id, 0, "Scope clause applies to installations.", {
      embeddingText: "other",
      sectionPath: ["Standard A", "1 Scope"],
    });
    const firstAnchor = makeChunk(first.id, 1, "alpha normative references A", {
      embeddingText: "alpha",
      sectionPath: ["Standard A", "2 References"],
    });
    const second = makeDocument("doc-g4second0000001", "Standard B");
    const secondScope = makeChunk(second.id, 0, "Scope clause applies to test methods.", {
      embeddingText: "other",
      sectionPath: ["Standard B", "1 Scope"],
    });
    const secondAnchor = makeChunk(second.id, 1, "alpha normative references B", {
      embeddingText: "alpha",
      sectionPath: ["Standard B", "2 References"],
    });
    await commitDoc(first, [firstScope, firstAnchor]);
    await commitDoc(second, [secondScope, secondAnchor]);

    const result = await pipeline.search("alpha", { topK: 2 });
    expect(result.hits.map((hit) => hit.citation.chunkId).sort()).toEqual(
      [firstAnchor.id, secondAnchor.id].sort(),
    );
    const contextIds = result.context.map((item) => item.citation.chunkId);
    expect(contextIds).toEqual(
      expect.arrayContaining([firstAnchor.id, secondAnchor.id, firstScope.id, secondScope.id]),
    );
    const firstScopeItem = result.context.find((item) => item.citation.chunkId === firstScope.id);
    const secondScopeItem = result.context.find((item) => item.citation.chunkId === secondScope.id);
    expect(firstScopeItem?.relation).toEqual({
      kind: "neighbor_chunk",
      anchorChunkId: firstAnchor.id,
      anchorRank: expect.any(Number),
    });
    expect(secondScopeItem?.relation).toEqual({
      kind: "neighbor_chunk",
      anchorChunkId: secondAnchor.id,
      anchorRank: expect.any(Number),
    });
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
      ["alpha", { filters: { chunkTypes: ["bogus"] } as unknown as SearchOptions["filters"] }],
      [
        "alpha",
        { filters: { excludeChunkTypes: ["table_bogus"] } as unknown as SearchOptions["filters"] },
      ],
      [
        "alpha",
        { filters: { chunkTypes: ["text", "unknown"] } as unknown as SearchOptions["filters"] },
      ],
      ["alpha", { filters: { metadata: {} } as unknown as SearchOptions["filters"] }],
      ["alpha", { filters: { metadata: null } as unknown as SearchOptions["filters"] }],
      ["alpha", { filters: { metadata: [] } as unknown as SearchOptions["filters"] }],
      [
        "alpha",
        { filters: { metadata: { nested: { a: 1 } } } as unknown as SearchOptions["filters"] },
      ],
      ["alpha", { filters: { metadata: { list: [1] } } as unknown as SearchOptions["filters"] }],
      [
        "alpha",
        { filters: { metadata: { nan: Number.NaN } } as unknown as SearchOptions["filters"] },
      ],
      [
        "alpha",
        {
          filters: {
            metadata: { inf: Number.POSITIVE_INFINITY },
          } as unknown as SearchOptions["filters"],
        },
      ],
      [
        "alpha",
        { filters: { metadata: { "bad key": "x" } } as unknown as SearchOptions["filters"] },
      ],
      [
        "alpha",
        {
          filters: {
            metadata: JSON.parse('{"__proto__":"x"}') as Record<string, string>,
          } as unknown as SearchOptions["filters"],
        },
      ],
      [
        "alpha",
        {
          filters: {
            metadata: { long: "x".repeat(1001) },
          } as unknown as SearchOptions["filters"],
        },
      ],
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
      makePipeline({ embeddingMaxInputChars: 500 }).search("alpha"),
      IndexNotReadyError,
      "index_stale",
    );
    await expectRejection(
      makePipeline({ embeddingQueryPrefix: "query: " }).search("alpha"),
      IndexNotReadyError,
      "index_stale",
    );
    await expectRejection(
      makePipeline({ embeddingDocumentPrefix: "passage: " }).search("alpha"),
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

  it("caches index validation per manifest indexVersion and revalidates after writes", async () => {
    await seedReadyIndex();
    const first = await pipeline.search("alpha");
    expect(first.hits.length).toBeGreaterThan(0);
    expect(vectorStore.calls.count).toBe(1);

    await pipeline.search("alpha", {
      filters: { documentIds: [first.hits[0]?.citation.documentId ?? ""] },
    });
    expect(vectorStore.calls.count).toBe(1);

    const newDoc = makeDocument("doc-1234567890abcdef", "New Doc");
    const newChunk = makeChunk(newDoc.id, 0, "Alpha delta new content.", {
      embeddingText: "alpha",
    });
    await commitDoc(newDoc, [newChunk]);
    await pipeline.search("alpha");
    expect(vectorStore.calls.count).toBe(2);

    const deleted = store.deleteDocuments([newDoc.id]);
    await vectorStore.delete(deleted.vectorRefs);
    await pipeline.search("alpha");
    expect(vectorStore.calls.count).toBe(3);

    vectorStore.resetCalls();
    const retryPipeline = makePipeline({});
    vectorStore.countError = new VectorStoreError("vector store unavailable", {
      code: "unavailable",
      retryable: true,
    });
    await expectRejection(retryPipeline.search("alpha"), VectorStoreError, "unavailable");
    expect(vectorStore.calls.count).toBe(1);
    vectorStore.countError = null;
    await retryPipeline.search("alpha");
    expect(vectorStore.calls.count).toBe(2);
  });

  it("pushes filters without materializing all chunk ids and handles empty filter arrays", async () => {
    const { doc1, doc1Chunks } = await seedReadyIndex();
    const getChunksSpy = vi.spyOn(store, "getChunks");
    const filtered = await pipeline.search("alpha", {
      filters: {
        documentIds: [doc1.id],
        pages: [2],
        chunkTypes: ["text"],
        excludeChunkTypes: ["table_row"],
      },
    });
    expect(filtered.hits.map((hit) => hit.citation.chunkId)).toEqual([doc1Chunks[1]?.id]);
    expect(getChunksSpy).not.toHaveBeenCalled();
    getChunksSpy.mockRestore();

    vectorStore.resetCalls();
    embedder.resetCalls();
    const events: Array<Record<string, unknown>> = [];
    for (const filters of [
      { documentIds: [] as string[] },
      { pages: [] as number[] },
      { chunkTypes: [] as ChunkType[] },
    ]) {
      const result = await pipeline.search("alpha", {
        filters,
        onTrace: (event) => events.push({ ...event }),
      });
      expect(result.hits).toEqual([]);
      expect(result.context).toEqual([]);
    }
    expect(
      events.filter((event) => event.status === "skipped").map((event) => event.stage),
    ).toEqual(expect.arrayContaining(["embed", "lexical", "dense", "fusion", "rerank", "context"]));
    expect(
      events.filter((event) => event.stage !== "index_check" && event.stage !== "rerank"),
    ).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ status: "skipped", code: "empty_filters" }),
      ]),
    );
    expect(embedder.calls).toEqual([]);
    expect(vectorStore.calls.search).toEqual([]);

    const excludedNothing = await pipeline.search("alpha", {
      filters: { excludeChunkTypes: [] },
    });
    expect(excludedNothing.hits.length).toBeGreaterThan(0);
  });

  it("validates SearchOptions.signal shape before index or network work", async () => {
    await seedReadyIndex();
    const invalidSignals: unknown[] = [
      null,
      {},
      { aborted: true },
      { aborted: false, addEventListener: () => {} },
      123,
      "signal",
    ];
    for (const signal of invalidSignals) {
      await expectRejection(
        pipeline.search("alpha", { signal: signal as AbortSignal }),
        InvalidArgumentError,
        "invalid_argument",
      );
    }
    expect(embedder.calls).toEqual([]);
    expect(vectorStore.calls.count).toBe(0);
    expect(vectorStore.calls.search).toEqual([]);
  });

  it("rejects pre-aborted search signals with EmbeddingError(aborted)", async () => {
    await seedReadyIndex();
    const controller = new AbortController();
    controller.abort(new Error("already cancelled"));
    const events: Array<Record<string, unknown>> = [];
    const error = await expectRejection(
      pipeline.search("alpha", {
        signal: controller.signal,
        onTrace: (event) => events.push({ ...event }),
      }),
      EmbeddingError,
      "aborted",
    );
    expect((error as EmbeddingError).retryable).toBe(false);
    expect(embedder.calls[0]?.options?.signal).toBe(controller.signal);
    expect(vectorStore.calls.search).toEqual([]);
    expect(events.find((event) => event.stage === "embed")).toMatchObject({
      status: "error",
      code: "aborted",
    });
  });

  it("aborts an in-flight query embedding through the search signal", async () => {
    await seedReadyIndex();
    const controller = new AbortController();
    let receivedSignal: AbortSignal | undefined;
    let markStarted: (() => void) | undefined;
    const started = new Promise<void>((resolve) => {
      markStarted = resolve;
    });
    const slowEmbedder = {
      embedQuery(_text: string, options?: { signal?: AbortSignal }): Promise<number[]> {
        receivedSignal = options?.signal;
        markStarted?.();
        return new Promise<number[]>((_resolve, reject) => {
          const signal = options?.signal;
          const fail = (): void => {
            reject(
              new EmbeddingError("embedding request aborted", {
                code: "aborted",
                retryable: false,
                cause: signal?.reason,
              }),
            );
          };
          if (signal?.aborted) {
            fail();
            return;
          }
          signal?.addEventListener("abort", fail, { once: true });
        });
      },
    };
    const events: Array<Record<string, unknown>> = [];
    const slowPipeline = makePipeline({ embedder: slowEmbedder });
    const searchPromise = slowPipeline.search("alpha", {
      signal: controller.signal,
      onTrace: (event) => events.push({ ...event }),
    });
    await started;
    expect(receivedSignal).toBe(controller.signal);
    controller.abort(new Error("cancel embed"));
    const error = await expectRejection(searchPromise, EmbeddingError, "aborted");
    expect((error as EmbeddingError).retryable).toBe(false);
    expect(vectorStore.calls.search).toEqual([]);
    expect(events.find((event) => event.stage === "embed")).toMatchObject({
      status: "error",
      code: "aborted",
    });
  });

  it("passes the search signal to rerank and aborts slow rerank with RerankError(aborted)", async () => {
    await seedReadyIndex();
    const controller = new AbortController();
    let receivedSignal: AbortSignal | undefined;
    let markStarted: (() => void) | undefined;
    const started = new Promise<void>((resolve) => {
      markStarted = resolve;
    });
    const fakeRerank = {
      maxCandidates: 64,
      maxTextChars: 4_000,
      async rerank(
        _query: string,
        _texts: string[],
        options?: { signal?: AbortSignal },
      ): Promise<never> {
        receivedSignal = options?.signal;
        markStarted?.();
        await new Promise<void>((resolve) => {
          const signal = options?.signal;
          if (signal?.aborted) {
            resolve();
            return;
          }
          signal?.addEventListener("abort", () => resolve(), { once: true });
        });
        throw new RerankError("rerank request aborted", {
          code: "aborted",
          retryable: false,
          attempts: 1,
        });
      },
    } as unknown as RerankClient;
    const events: Array<Record<string, unknown>> = [];
    const rerankPipeline = makePipeline({ rerankClient: fakeRerank, rerankEnabled: true });
    const searchPromise = rerankPipeline.search("alpha", {
      signal: controller.signal,
      onTrace: (event) => events.push({ ...event }),
    });
    await started;
    expect(receivedSignal).toBe(controller.signal);
    controller.abort(new Error("cancel rerank"));
    const error = await expectRejection(searchPromise, RerankError, "aborted");
    expect((error as RerankError).retryable).toBe(false);
    expect(events.find((event) => event.stage === "rerank")).toMatchObject({
      status: "error",
      code: "aborted",
    });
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
