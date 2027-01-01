import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Chunk } from "../../../src/domain/chunks.js";
import { matchesChunkFilters } from "../../../src/retrieval/filters.js";
import type { RetrievalPipeline } from "../../../src/retrieval/pipeline.js";
import type { EvidenceStore } from "../../../src/storage/evidence/index.js";
import type { FakeEmbedder } from "../../fakes/fake-embedder.js";
import type { FakeVectorStore } from "../../fakes/fake-vector-store.js";
import {
  createRetrievalPipelineHarness,
  makeChunk,
  makeDocument,
} from "./retrieval-pipeline-helpers.js";

const harness = createRetrievalPipelineHarness();
const { commitDoc, seedReadyIndex } = harness;

let store: EvidenceStore;
let vectorStore: FakeVectorStore;
let embedder: FakeEmbedder;
let pipeline: RetrievalPipeline;

describe("RetrievalPipeline", () => {
  beforeEach(() => {
    const ctx = harness.setup();
    store = ctx.store;
    vectorStore = ctx.vectorStore;
    embedder = ctx.embedder;
    pipeline = ctx.pipeline;
  });

  afterEach(() => harness.cleanup());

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
      contractVersion: "5",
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
      onTrace: (event) => {
        events.push({ ...event });
      },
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
});
