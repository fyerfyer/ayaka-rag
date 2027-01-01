import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { ChunkType, MediaReference } from "../../../src/contracts/retrieval.js";
import type { Chunk } from "../../../src/domain/chunks.js";
import { makeChunkId } from "../../../src/domain/ids.js";
import { InvalidArgumentError, StorageError } from "../../../src/errors.js";
import type { Db } from "../../../src/storage/sqlite.js";
import type { FakeEmbedder } from "../../fakes/fake-embedder.js";
import { FakeRerankServer } from "../../fakes/fake-rerank-server.js";
import type { FakeVectorStore } from "../../fakes/fake-vector-store.js";
import {
  createStructuredRetrievalHarness,
  makeChunk,
  makeDocument,
} from "./structured-rerank-helpers.js";

const harness = createStructuredRetrievalHarness();
const { commitDoc, makePipeline, makeRerankClient } = harness;

let db: Db;
let vectorStore: FakeVectorStore;
let embedder: FakeEmbedder;

describe("structured retrieval, rerank, neighbor context, and tracing", () => {
  beforeEach(() => {
    const ctx = harness.setup();
    db = ctx.db;
    vectorStore = ctx.vectorStore;
    embedder = ctx.embedder;
  });

  afterEach(() => harness.cleanup());

  it("retrieves table chunks with canonical citation locators and applies chunk type filters", async () => {
    const document = makeDocument("doc-table00000001", "Table Doc");
    const tableId = "t-fixture";
    const tableChunk = makeChunk(document.id, 0, "alpha row one value", {
      chunkType: "table_row",
      tableId,
      rowIndex: 1,
      cellIds: ["cell-1"],
      headerPath: ["Values > FY2024"],
      pageStart: 2,
      pageEnd: 2,
      sectionPath: ["Table Section"],
      blockIds: ["b-table"],
    });
    const cellChunk = makeChunk(document.id, 1, "alpha cell one value", {
      chunkType: "table_cell",
      tableId,
      rowIndex: 1,
      cellIds: ["cell-1"],
      headerPath: ["Revenue", "FY2024"],
      pageStart: 2,
      pageEnd: 2,
      sectionPath: ["Table Section"],
      blockIds: ["b-table"],
    });
    const schemaChunk = makeChunk(document.id, 2, "alpha schema caption", {
      chunkType: "table_schema",
      tableId,
      rowIndex: null,
      cellIds: ["cell-1"],
      headerPath: ["FY2024"],
      pageStart: 2,
      pageEnd: 2,
      sectionPath: ["Table Section"],
      blockIds: ["b-table"],
    });
    await commitDoc(document, [tableChunk, cellChunk, schemaChunk]);
    const pipeline = makePipeline();

    const result = await pipeline.search("alpha", { topK: 5 });
    expect(result.hits.map((hit) => hit.chunkType).sort()).toEqual([
      "table_cell",
      "table_row",
      "table_schema",
    ]);
    const rowHit = result.hits.find((hit) => hit.citation.chunkId === tableChunk.id);
    expect(rowHit?.citation.locator).toMatchObject({
      tableId,
      rowIndex: 1,
      cellIds: ["cell-1"],
      pages: [2],
      blockIds: ["b-table"],
    });
    const schemaHit = result.hits.find((hit) => hit.citation.chunkId === schemaChunk.id);
    expect(schemaHit?.citation.locator).toMatchObject({ tableId, cellIds: ["cell-1"] });
    expect(schemaHit?.citation.locator).not.toHaveProperty("rowIndex");

    vectorStore.resetCalls();
    embedder.resetCalls();
    const filtered = await pipeline.search("alpha", {
      filters: { chunkTypes: ["table_row"], excludeChunkTypes: ["table_cell"] },
    });
    expect(filtered.hits.map((hit) => hit.citation.chunkId)).toEqual([tableChunk.id]);
    expect(filtered.hits[0]?.chunkType).toBe("table_row");
    expect(vectorStore.calls.search[0]?.filters).toEqual({
      chunkTypes: ["table_row"],
      excludeChunkTypes: ["table_cell"],
    });

    for (const filters of [
      { chunkTypes: ["bogus" as ChunkType] },
      { excludeChunkTypes: ["bogus" as ChunkType] },
    ]) {
      await expect(pipeline.search("alpha", { filters })).rejects.toBeInstanceOf(
        InvalidArgumentError,
      );
    }
  });

  it("maps validated media metadata to citations only when present", async () => {
    const document = makeDocument("doc-media00000001", "Media Doc");
    const media: MediaReference = {
      figureId: "fig-01234567-0001-0001",
      blockId: "b-image",
      page: 1,
      kind: "image",
      assetName: "b-image.png",
      mimeType: "image/png",
    };
    const boundChunk = makeChunk(document.id, 0, "alpha body with caption", {
      blockIds: ["b-text", "b-image"],
      metadata: {
        binding: "inline_neighbor",
        linkedFigureIds: [media.figureId],
        media: [media],
      },
    });
    const plainChunk = makeChunk(document.id, 1, "beta plain text");
    await commitDoc(document, [boundChunk, plainChunk]);
    const pipeline = makePipeline();

    const mediaResult = await pipeline.search("alpha", { topK: 2 });
    const mediaHit = mediaResult.hits.find((hit) => hit.citation.chunkId === boundChunk.id);
    expect(mediaHit?.citation.media).toEqual([media]);

    const plainResult = await pipeline.search("beta", { topK: 2 });
    const plainHit = plainResult.hits.find((hit) => hit.citation.chunkId === plainChunk.id);
    expect(plainHit?.citation).not.toHaveProperty("media");
    expect(mediaHit?.citation).toHaveProperty("media");
  });

  it("fails fast on corrupt media metadata during search", async () => {
    const document = makeDocument("doc-corrupt000001");
    const chunk = makeChunk(document.id, 0, "alpha text", {
      metadata: { media: [{ figureId: "fig-1" }] },
    });
    await commitDoc(document, [chunk]);
    await expect(makePipeline().search("alpha")).rejects.toBeInstanceOf(StorageError);
  });

  it("adds canonical neighbor chunks to context without changing hits, respecting rank/relation/budget/filters", async () => {
    const document = makeDocument("doc-neighbor000001");
    const chunks = [
      makeChunk(document.id, 0, "alpha middle chunk", {
        sectionPath: ["Main"],
        blockIds: ["b-1"],
        metadata: {},
      }),
      makeChunk(document.id, 1, "context neighbor before", {
        sectionPath: ["Main"],
        blockIds: ["b-0"],
        metadata: {},
      }),
      makeChunk(document.id, 2, "context neighbor after", {
        sectionPath: ["Main"],
        blockIds: ["b-2"],
        metadata: {},
      }),
    ];
    // Use explicit chunk indices matching content order: middle is index 1.
    const before = chunks[1] as Chunk;
    const middle = chunks[0] as Chunk;
    const after = chunks[2] as Chunk;
    const ordered = [
      { ...before, chunkIndex: 0, id: makeChunkId(document.id, 0) },
      { ...middle, chunkIndex: 1, id: makeChunkId(document.id, 1) },
      { ...after, chunkIndex: 2, id: makeChunkId(document.id, 2) },
    ];
    await commitDoc(document, ordered);
    const pipeline = makePipeline();

    const result = await pipeline.search("alpha", { topK: 1 });
    expect(result.hits).toHaveLength(1);
    expect(result.hits[0]?.citation.chunkId).toBe(makeChunkId(document.id, 1));
    expect(result.hits[0]?.relation).toBeUndefined();
    expect(result.context.map((item) => item.citation.chunkId)).toEqual([
      makeChunkId(document.id, 1),
      makeChunkId(document.id, 0),
      makeChunkId(document.id, 2),
    ]);
    const neighbor = result.context[1];
    expect(neighbor?.rank).toBe(1);
    expect(neighbor?.relation).toEqual({
      kind: "neighbor_chunk",
      anchorChunkId: makeChunkId(document.id, 1),
      anchorRank: 1,
    });
    expect(neighbor?.scores).toEqual({ channels: {} });
    expect(result.context[2]?.relation).toEqual({
      kind: "neighbor_chunk",
      anchorChunkId: makeChunkId(document.id, 1),
      anchorRank: 1,
    });

    // Filter excluding neighbor pages prevents expansion.
    db.prepare("UPDATE chunks SET page_start = 2, page_end = 2 WHERE id IN (?, ?)").run(
      ordered[0]?.id,
      ordered[2]?.id,
    );
    const pageFiltered = await pipeline.search("alpha", {
      topK: 1,
      filters: { pages: [1] },
    });
    expect(pageFiltered.hits).toHaveLength(1);
    expect(pageFiltered.context.map((item) => item.citation.chunkId)).toEqual([
      makeChunkId(document.id, 1),
    ]);

    // Budget full leaves no room for neighbors.
    const tight = await pipeline.search("alpha", {
      topK: 1,
      maxContextChars: result.hits[0]?.content.length ?? 0,
    });
    expect(tight.context).toHaveLength(1);
    expect(tight.context[0]?.relation).toBeUndefined();
  });

  it("deduplicates punctuation-variant neighbor content and preserves budget for later anchors", async () => {
    const server = new FakeRerankServer();
    const { url } = await server.start();
    try {
      const neighborTexts = [
        "neighbor context one",
        'Level 19: Epic Boon (see "Feats")',
        "Level 19: Epic Boon (see “Feats”)",
        "neighbor context four",
        "neighbor context five",
        "neighbor context six",
        "neighbor context seven",
      ];
      const anchors: Chunk[] = [];
      const neighbors: Chunk[] = [];
      for (let index = 0; index < 7; index += 1) {
        const documentId = `doc-nbd0000${index + 1}0000001`;
        const document = makeDocument(documentId, `Neighbor Doc ${index + 1}`);
        const anchor = makeChunk(document.id, 0, `alpha anchor ${index + 1}`, {
          sectionPath: ["Main"],
        });
        const neighbor = makeChunk(document.id, 1, neighborTexts[index] ?? "", {
          sectionPath: ["Main"],
        });
        anchors.push(anchor);
        neighbors.push(neighbor);
        await commitDoc(document, [anchor, neighbor]);
      }
      server.scoreForText = (text) => {
        const match = /alpha anchor (\d+)/.exec(text);
        return match ? 1 - Number(match[1]) / 20 : 0.01;
      };
      const client = makeRerankClient(url, { maxCandidates: 10, maxTextChars: 400 });
      const pipeline = makePipeline({ rerankClient: client, rerankEnabled: true });

      const result = await pipeline.search("alpha", { topK: 7 });
      expect(result.hits.map((hit) => hit.citation.chunkId)).toEqual(
        anchors.map((anchor) => anchor.id),
      );
      const neighborEvidence = result.context.filter((item) => item.relation !== undefined);
      expect(neighborEvidence.map((item) => item.relation?.anchorRank)).toEqual([1, 2, 4, 5, 6, 7]);
      expect(neighborEvidence.map((item) => item.citation.chunkId)).toEqual([
        neighbors[0]?.id,
        neighbors[1]?.id,
        neighbors[3]?.id,
        neighbors[4]?.id,
        neighbors[5]?.id,
        neighbors[6]?.id,
      ]);
    } finally {
      await server.close();
    }
  });

  it("gives each anchor a first neighbor before filling second neighbors", async () => {
    const server = new FakeRerankServer();
    const { url } = await server.start();
    try {
      const anchors: Chunk[] = [];
      for (let index = 0; index < 6; index += 1) {
        const documentId = `doc-nbf0000${index + 1}0000001`;
        const document = makeDocument(documentId, `Fair Doc ${index + 1}`);
        const before = makeChunk(document.id, 0, `context before ${index + 1}`, {
          sectionPath: ["Main"],
        });
        const anchor = makeChunk(document.id, 1, `alpha fair anchor ${index + 1}`, {
          sectionPath: ["Main"],
        });
        const after = makeChunk(document.id, 2, `context after ${index + 1}`, {
          sectionPath: ["Main"],
        });
        anchors.push(anchor);
        await commitDoc(document, [before, anchor, after]);
      }
      server.scoreForText = (text) => {
        const match = /alpha fair anchor (\d+)/.exec(text);
        return match ? 1 - Number(match[1]) / 20 : 0.01;
      };
      const client = makeRerankClient(url, { maxCandidates: 10, maxTextChars: 400 });
      const pipeline = makePipeline({ rerankClient: client, rerankEnabled: true });

      const result = await pipeline.search("alpha", { topK: 6 });
      expect(result.hits.map((hit) => hit.citation.chunkId)).toEqual(
        anchors.map((anchor) => anchor.id),
      );
      const neighborEvidence = result.context.filter((item) => item.relation !== undefined);
      expect(neighborEvidence).toHaveLength(6);
      expect(neighborEvidence.map((item) => item.relation?.anchorRank)).toEqual([1, 2, 3, 4, 5, 6]);
    } finally {
      await server.close();
    }
  });

  it("adds adjacent table_row neighbors with neighbor_table_row relation", async () => {
    const document = makeDocument("doc-tableneighbor1");
    const tableId = "t-rows";
    const row1 = makeChunk(document.id, 0, "row one text", {
      chunkType: "table_row",
      tableId,
      rowIndex: 1,
      cellIds: ["c1"],
      headerPath: ["H"],
    });
    const row2 = makeChunk(document.id, 1, "alpha row two", {
      chunkType: "table_row",
      tableId,
      rowIndex: 2,
      cellIds: ["c2"],
      headerPath: ["H"],
    });
    const row3 = makeChunk(document.id, 2, "row three text", {
      chunkType: "table_row",
      tableId,
      rowIndex: 3,
      cellIds: ["c3"],
      headerPath: ["H"],
    });
    const otherTable = makeChunk(document.id, 3, "row two other table", {
      chunkType: "table_row",
      tableId: "t-other",
      rowIndex: 2,
      cellIds: ["c4"],
      headerPath: ["H"],
    });
    await commitDoc(document, [row1, row2, row3, otherTable]);

    const result = await makePipeline().search("alpha", { topK: 1 });
    expect(result.hits.map((hit) => hit.citation.chunkId)).toEqual([row2.id]);
    const contextIds = result.context.map((item) => item.citation.chunkId);
    expect(contextIds).toEqual([row2.id, row1.id, row3.id]);
    const neighbors = result.context.filter((item) => item.relation !== undefined);
    expect(neighbors).toHaveLength(2);
    for (const item of neighbors) {
      expect(item.relation?.kind).toBe("neighbor_table_row");
      expect(item.relation?.anchorChunkId).toBe(row2.id);
      expect(item.rank).toBe(1);
      expect(item.chunkType).toBe("table_row");
      expect(item.citation.locator.tableId).toBe(tableId);
      expect(item.citation.locator.rowIndex).not.toBeNull();
    }
    expect(contextIds).not.toContain(otherTable.id);
  });
});
