import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Table } from "../../../src/contracts/documents.js";
import type { Chunk } from "../../../src/domain/chunks.js";
import { FakeRerankServer } from "../../fakes/fake-rerank-server.js";
import {
  createStructuredRetrievalHarness,
  makeChunk,
  makeDocument,
} from "./structured-rerank-helpers.js";

const harness = createStructuredRetrievalHarness();
const { commitDoc, makeHeaderCells, makePipeline, makeRerankClient } = harness;

describe("structured retrieval, rerank, neighbor context, and tracing", () => {
  beforeEach(() => {
    harness.setup();
  });

  afterEach(() => harness.cleanup());

  it("treats duplicate table captions across documents as one table group for hit caps", async () => {
    const server = new FakeRerankServer();
    const { url } = await server.start();
    try {
      const oldDoc = makeDocument("doc-oldedition0001", "Old Edition");
      const newDoc = makeDocument("doc-newedition0001", "New Edition");
      const oldRows = [1, 2, 3].map((rowIndex) =>
        makeChunk(oldDoc.id, rowIndex - 1, `alpha old row ${rowIndex}`, {
          chunkType: "table_row",
          tableId: "t-old-edition",
          rowIndex,
          cellIds: [`old-${rowIndex}`],
          headerPath: ["Code", "Meaning"],
        }),
      );
      const newRows = [1, 2].map((rowIndex) =>
        makeChunk(newDoc.id, rowIndex - 1, `alpha new row ${rowIndex}`, {
          chunkType: "table_row",
          tableId: "t-new-edition",
          rowIndex,
          cellIds: [`new-${rowIndex}`],
          headerPath: ["Code", "Meaning"],
        }),
      );
      const anchor = makeChunk(oldDoc.id, 3, "alpha text anchor", {
        embeddingText: "alpha",
        headerPath: [],
      });
      const makeSmallTable = (id: string, documentId: string, rowCount: number): Table => ({
        id,
        blockId: `b-${id}`,
        documentId,
        pageIndex: 1,
        bbox: null,
        caption: "Summary Table",
        footnotes: [],
        nRows: rowCount + 1,
        nCols: 2,
        headerRows: 1,
        headerCols: 0,
        html: "",
        markdown: "",
        unit: "",
        scale: 1,
      });
      await commitDoc(
        oldDoc,
        [...oldRows, anchor],
        [makeSmallTable("t-old-edition", oldDoc.id, 3)],
        makeHeaderCells("t-old-edition", oldDoc.id, ["Code", "Meaning"]),
      );
      await commitDoc(
        newDoc,
        newRows,
        [makeSmallTable("t-new-edition", newDoc.id, 2)],
        makeHeaderCells("t-new-edition", newDoc.id, ["Code", "Meaning"]),
      );
      server.scoreForText = (text) => {
        if (text.includes("old row 1")) return 0.9;
        if (text.includes("old row 2")) return 0.8;
        if (text.includes("old row 3")) return 0.7;
        if (text.includes("new row 1")) return 0.6;
        if (text.includes("new row 2")) return 0.5;
        if (text.includes("text anchor")) return 0.4;
        return 0.1;
      };
      const client = makeRerankClient(url, { maxCandidates: 10, maxTextChars: 400 });
      const pipeline = makePipeline({ rerankClient: client, rerankEnabled: true });

      const result = await pipeline.search("alpha", { topK: 3 });
      expect(result.hits.map((hit) => hit.citation.chunkId)).toEqual([
        oldRows[0]?.id,
        oldRows[1]?.id,
        anchor.id,
      ]);
      expect(result.hits.filter((hit) => hit.chunkType === "table_row")).toHaveLength(2);
    } finally {
      await server.close();
    }
  });

  it("does not merge different tables that share a caption but have different headers", async () => {
    const server = new FakeRerankServer();
    const { url } = await server.start();
    try {
      const oldDoc = makeDocument("doc-firstheaders01", "First Doc");
      const newDoc = makeDocument("doc-secondheader02", "Second Doc");
      const oldRows = [1, 2, 3].map((rowIndex) =>
        makeChunk(oldDoc.id, rowIndex - 1, `alpha first table row ${rowIndex}`, {
          chunkType: "table_row",
          tableId: "t-first-headers",
          rowIndex,
          cellIds: [`first-${rowIndex}`],
          headerPath: ["Code", "Meaning"],
        }),
      );
      const newRows = [1, 2].map((rowIndex) =>
        makeChunk(newDoc.id, rowIndex - 1, `alpha second table row ${rowIndex}`, {
          chunkType: "table_row",
          tableId: "t-second-headers",
          rowIndex,
          cellIds: [`second-${rowIndex}`],
          headerPath: ["Code", "Value"],
        }),
      );
      const anchor = makeChunk(oldDoc.id, 3, "alpha text anchor", {
        embeddingText: "alpha",
      });
      const makeTable = (id: string, documentId: string, rowCount: number): Table => ({
        id,
        blockId: `b-${id}`,
        documentId,
        pageIndex: 1,
        bbox: null,
        caption: "Summary Table",
        footnotes: [],
        nRows: rowCount + 1,
        nCols: 2,
        headerRows: 1,
        headerCols: 0,
        html: "",
        markdown: "",
        unit: "",
        scale: 1,
      });
      await commitDoc(
        oldDoc,
        [...oldRows, anchor],
        [makeTable("t-first-headers", oldDoc.id, 3)],
        makeHeaderCells("t-first-headers", oldDoc.id, ["Code", "Meaning"]),
      );
      await commitDoc(
        newDoc,
        newRows,
        [makeTable("t-second-headers", newDoc.id, 2)],
        makeHeaderCells("t-second-headers", newDoc.id, ["Code", "Value"]),
      );
      server.scoreForText = (text) => {
        if (text.includes("first table row 1")) return 0.9;
        if (text.includes("first table row 2")) return 0.8;
        if (text.includes("first table row 3")) return 0.7;
        if (text.includes("second table row 1")) return 0.6;
        if (text.includes("second table row 2")) return 0.5;
        if (text.includes("text anchor")) return 0.4;
        return 0.1;
      };
      const client = makeRerankClient(url, { maxCandidates: 10, maxTextChars: 400 });
      const pipeline = makePipeline({ rerankClient: client, rerankEnabled: true });

      const result = await pipeline.search("alpha", { topK: 3 });
      expect(result.hits.map((hit) => hit.citation.chunkId)).toEqual([
        oldRows[0]?.id,
        oldRows[1]?.id,
        newRows[0]?.id,
      ]);
      expect(result.hits.filter((hit) => hit.chunkType === "table_row")).toHaveLength(3);
    } finally {
      await server.close();
    }
  });

  it("expands small table rows without starving a higher-ranked text anchor neighbor", async () => {
    const document = makeDocument("doc-smallstarve001", "Small Table");
    const tableId = "t-sixteen-rows";
    const neighbor = makeChunk(document.id, 0, "neighbor before anchor", {
      embeddingText: "other",
      sectionPath: ["Main"],
    });
    const anchor = makeChunk(document.id, 1, "alpha text anchor", {
      embeddingText: "alpha",
      sectionPath: ["Main"],
    });
    const rows = Array.from({ length: 16 }, (_, index) => index + 1).map((rowIndex) =>
      makeChunk(document.id, rowIndex + 1, `alpha layer ${rowIndex}`, {
        chunkType: "table_row",
        tableId,
        rowIndex,
        cellIds: [`c-${rowIndex}`],
        headerPath: ["Layer"],
      }),
    );
    const table: Table = {
      id: tableId,
      blockId: "b-sixteen-table",
      documentId: document.id,
      pageIndex: 1,
      bbox: null,
      caption: "Layers",
      footnotes: [],
      nRows: 17,
      nCols: 2,
      headerRows: 1,
      headerCols: 0,
      html: "",
      markdown: "",
      unit: "",
      scale: 1,
    };
    await commitDoc(document, [neighbor, anchor, ...rows], [table]);
    const result = await makePipeline({ defaultTopK: 2 }).search("alpha", { topK: 2 });
    expect(result.hits.map((hit) => hit.citation.chunkId)).toEqual([anchor.id, rows[0]?.id]);
    const contextIds = result.context.map((item) => item.citation.chunkId);
    expect(contextIds).toContain(neighbor.id);
    expect(
      result.context.filter((item) => item.relation?.kind === "neighbor_table_row"),
    ).toHaveLength(5);
  });

  it("keeps window1 table neighbors for tables above the small-table threshold", async () => {
    const document = makeDocument("doc-largetable0001", "Large Table");
    const tableId = "t-seventeen-rows";
    const rows = Array.from({ length: 17 }, (_, index) => index + 1).map((rowIndex) =>
      makeChunk(document.id, rowIndex - 1, `alpha layer ${rowIndex}`, {
        chunkType: "table_row",
        tableId,
        rowIndex,
        cellIds: [`c-${rowIndex}`],
        headerPath: ["Layer"],
      }),
    );
    const table: Table = {
      id: tableId,
      blockId: "b-seventeen-table",
      documentId: document.id,
      pageIndex: 1,
      bbox: null,
      caption: "Layers",
      footnotes: [],
      nRows: 18,
      nCols: 2,
      headerRows: 1,
      headerCols: 0,
      html: "",
      markdown: "",
      unit: "",
      scale: 1,
    };
    await commitDoc(document, rows, [table]);
    const result = await makePipeline().search("alpha", { topK: 1 });
    expect(result.hits.map((hit) => hit.citation.chunkId)).toEqual([rows[0]?.id]);
    const tableNeighbors = result.context.filter(
      (item) => item.relation?.kind === "neighbor_table_row",
    );
    expect(tableNeighbors).toHaveLength(1);
    expect(tableNeighbors[0]?.citation.locator.rowIndex).toBe(2);
  });

  it("expands remaining rows of a small table into context when a table row hits", async () => {
    const document = makeDocument("doc-smalltable0001", "Small Table");
    const tableId = "t-small-rows";
    const rows = [1, 2, 3, 4, 5, 6, 7].map((rowIndex) =>
      makeChunk(document.id, rowIndex - 1, `alpha layer ${rowIndex}`, {
        chunkType: "table_row",
        tableId,
        rowIndex,
        cellIds: [`c-${rowIndex}`],
        headerPath: ["Layer"],
      }),
    );
    const table: Table = {
      id: tableId,
      blockId: "b-small-table",
      documentId: document.id,
      pageIndex: 1,
      bbox: null,
      caption: "Layers",
      footnotes: [],
      nRows: 8,
      nCols: 2,
      headerRows: 1,
      headerCols: 0,
      html: "",
      markdown: "",
      unit: "",
      scale: 1,
    };
    await commitDoc(document, rows, [table]);

    const result = await makePipeline().search("alpha", { topK: 2 });
    expect(result.hits).toHaveLength(2);
    expect(result.hits.every((hit) => hit.chunkType === "table_row")).toBe(true);
    const contextIds = result.context.map((item) => item.citation.chunkId);
    expect(contextIds).toEqual(expect.arrayContaining(rows.map((row) => row.id)));
    const tableNeighbors = result.context.filter(
      (item) => item.relation?.kind === "neighbor_table_row",
    );
    expect(tableNeighbors).toHaveLength(5);
  });

  it("caps neighbors at six total", async () => {
    const docs = [
      makeDocument("doc-cap000010000001"),
      makeDocument("doc-cap000020000002"),
      makeDocument("doc-cap000030000003"),
    ];
    for (const [docIndex, document] of docs.entries()) {
      const chunks: Chunk[] = [];
      for (let index = 0; index < 3; index += 1) {
        chunks.push(
          makeChunk(
            document.id,
            index,
            index === 1 ? `alpha anchor ${docIndex}` : `neighbor text ${docIndex}-${index}`,
            { sectionPath: ["S"], blockIds: [`b-${docIndex}-${index}`] },
          ),
        );
      }
      await commitDoc(document, chunks);
    }
    const result = await makePipeline().search("alpha", { topK: 3 });
    expect(result.hits).toHaveLength(3);
    const neighbors = result.context.filter((item) => item.relation !== undefined);
    expect(neighbors).toHaveLength(6);
    for (const neighbor of neighbors) {
      expect(neighbor.relation?.kind).toBe("neighbor_chunk");
    }
  });

  it("skips empty and duplicate neighbor chunks", async () => {
    const document = makeDocument("doc-emptynb0000001");
    const anchor = makeChunk(document.id, 1, "alpha anchor", { blockIds: ["b-anchor"] });
    const empty = makeChunk(document.id, 0, "   ", { blockIds: ["b-empty"] });
    const duplicateText = makeChunk(document.id, 2, "alpha anchor", { blockIds: ["b-dup"] });
    await commitDoc(document, [empty, anchor, duplicateText]);

    const result = await makePipeline().search("alpha", { topK: 1 });
    expect(result.hits).toHaveLength(1);
    expect(result.context).toHaveLength(1);
    expect(result.context[0]?.citation.chunkId).toBe(anchor.id);
  });
});
