import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { EmbeddingError, StorageError } from "../../../src/errors.js";
import { LexicalIndex } from "../../../src/indexing/lexical.js";
import { loadLanguageResource } from "../../../src/resources.js";
import type { RetrievalPipeline } from "../../../src/retrieval/pipeline.js";
import type { EvidenceStore } from "../../../src/storage/evidence/index.js";
import type { Db } from "../../../src/storage/sqlite.js";
import type { FakeEmbedder } from "../../fakes/fake-embedder.js";
import type { FakeVectorStore } from "../../fakes/fake-vector-store.js";
import {
  createRetrievalPipelineHarness,
  expectRejection,
  keywordVector,
  makeChunk,
  makeDocument,
} from "./retrieval-pipeline-helpers.js";

const harness = createRetrievalPipelineHarness();
const { makePipeline, commitDoc, seedReadyIndex } = harness;

let db: Db;
let store: EvidenceStore;
let vectorStore: FakeVectorStore;
let embedder: FakeEmbedder;
let pipeline: RetrievalPipeline;

describe("RetrievalPipeline", () => {
  beforeEach(() => {
    const ctx = harness.setup();
    db = ctx.db;
    store = ctx.store;
    vectorStore = ctx.vectorStore;
    embedder = ctx.embedder;
    pipeline = ctx.pipeline;
  });

  afterEach(() => harness.cleanup());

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
    expect(result.contractVersion).toBe("5");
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
});
