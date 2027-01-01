import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { ChunkType } from "../../../src/contracts/retrieval.js";
import type { RetrievalPipeline } from "../../../src/retrieval/pipeline.js";
import {
  createRetrievalPipelineHarness,
  makeChunk,
  makeDocument,
} from "./retrieval-pipeline-helpers.js";

const harness = createRetrievalPipelineHarness();
const { commitDoc } = harness;

let pipeline: RetrievalPipeline;

describe("RetrievalPipeline", () => {
  beforeEach(() => {
    const ctx = harness.setup();
    pipeline = ctx.pipeline;
  });

  afterEach(() => harness.cleanup());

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
});
