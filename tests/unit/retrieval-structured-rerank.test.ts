import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PROJECTION_CONFIG, PROJECTION_VERSION, RERANK_DEFAULTS } from "../../src/config/index.js";
import {
  IndexNotReadyError,
  InvalidArgumentError,
  RerankError,
  StorageError,
} from "../../src/errors.js";
import { getChunkingHash } from "../../src/indexing/chunking.js";
import { LexicalIndex } from "../../src/indexing/lexical.js";
import { buildVectorRecords } from "../../src/ingestion/document.js";
import {
  type Chunk,
  type ChunkType,
  type Document,
  type EvidenceRelation,
  type MediaReference,
  makeChunkContentHash,
  makeChunkId,
  sha256Hex,
  type Table,
  type TableCell,
} from "../../src/models.js";
import { RetrievalPipeline, type RetrievalPipelineOptions } from "../../src/retrieval/pipeline.js";
import { RerankClient } from "../../src/retrieval/rerank.js";
import { EvidenceStore } from "../../src/storage/evidence-store.js";
import { type Db, openDatabase } from "../../src/storage/sqlite.js";
import { FakeEmbedder } from "../fakes/fake-embedder.js";
import { FakeRerankServer } from "../fakes/fake-rerank-server.js";
import { FakeVectorStore } from "../fakes/fake-vector-store.js";

function keywordVector(text: string): number[] {
  const lower = text.toLowerCase();
  if (lower.includes("alpha")) return [1, 0, 0, 0];
  if (lower.includes("beta")) return [0, 1, 0, 0];
  if (lower.includes("gamma")) return [0, 0, 1, 0];
  return [0, 0, 0, 1];
}

function makeDocument(
  documentId: string,
  title = "Document Title",
  overrides: Partial<Document> = {},
): Document {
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

function makeChunk(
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

describe("structured retrieval, rerank, neighbor context, and tracing", () => {
  let db: Db;
  let store: EvidenceStore;
  let vectorStore: FakeVectorStore;
  let embedder: FakeEmbedder;
  let lexical: LexicalIndex;

  beforeEach(() => {
    db = openDatabase(":memory:");
    store = new EvidenceStore(db);
    vectorStore = new FakeVectorStore({ name: "fake-vector", collection: "fake_chunks" });
    embedder = new FakeEmbedder({ dimension: 4, response: (texts) => texts.map(keywordVector) });
    lexical = new LexicalIndex(db, { stopwords: new Set(["the"]) });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    if (db.open) db.close();
  });

  async function commitDoc(
    document: Document,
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
    db.prepare(
      "INSERT INTO documents (id, source_path, source_hash, filename, title, page_count, parser_version, parser_fingerprint, normalizer_version, created_at, metadata_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    ).run(
      document.id,
      document.sourcePath,
      document.sourceHash,
      document.filename,
      document.title,
      document.pageCount,
      document.parserVersion,
      document.parserFingerprint,
      document.normalizerVersion,
      document.createdAt,
      "{}",
    );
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

  it("reranks candidates through the TEI endpoint, preserving fused scores and trace events", async () => {
    const server = new FakeRerankServer();
    const { url } = await server.start();
    try {
      const document = makeDocument("doc-rerank0000001", "Rerank Doc");
      const chunks = [
        makeChunk(document.id, 0, "alpha first", { sectionPath: ["One"] }),
        makeChunk(document.id, 1, "alpha second", { sectionPath: ["Two"] }),
        makeChunk(document.id, 2, "alpha third", { sectionPath: ["Three"] }),
      ];
      await commitDoc(document, chunks);
      server.scoreForText = (text) => {
        if (text.includes("alpha third")) return 0.9;
        if (text.includes("alpha second")) return 0.5;
        return 0.1;
      };
      const client = makeRerankClient(url, {
        maxCandidates: 2,
        maxTextChars: 40,
        apiKey: "rk-secret-token",
      });
      const events: Array<Record<string, unknown>> = [];
      const pipeline = makePipeline({ rerankClient: client, rerankEnabled: true });

      const result = await pipeline.search("alpha", {
        topK: 2,
        onTrace: (event) => events.push({ ...event }),
      });

      expect(server.requests).toHaveLength(1);
      const request = server.requests[0];
      expect(request?.path).toBe("/rerank");
      expect(request?.headers.authorization).toBe("Bearer rk-secret-token");
      expect(request?.body).toMatchObject({ query: "alpha", truncate: true });
      const requestBody = request?.body as { texts?: string[] } | undefined;
      const texts = requestBody?.texts ?? [];
      expect(texts).toEqual(["alpha first", "alpha second"]);
      for (const text of texts) {
        expect(text.length).toBeLessThanOrEqual(40);
        expect(text).not.toContain("Rerank Doc");
      }
      expect(result.hits[0]?.citation.chunkId).toBe(chunks[1]?.id);
      expect(result.hits[0]?.scores?.rerank).toBe(0.5);
      expect(result.hits[0]?.scores?.fused).toBeGreaterThan(0);
      expect(result.hits[0]?.scores?.channels?.dense).toBeDefined();
      expect(result.hits[1]?.citation.chunkId).toBe(chunks[0]?.id);
      expect(result.hits[1]?.scores?.rerank).toBe(0.1);

      const stages = events.map((event) => event.stage);
      expect(stages).toEqual(
        expect.arrayContaining([
          "index_check",
          "embed",
          "lexical",
          "dense",
          "fusion",
          "rerank",
          "context",
        ]),
      );
      for (const event of events) {
        expect(event.durationMs).toBeGreaterThanOrEqual(0);
        expect(["ok", "skipped", "error"]).toContain(event.status);
        expect(
          Object.keys(event).every((key) =>
            ["stage", "durationMs", "status", "code", "retries", "candidates"].includes(key),
          ),
        ).toBe(true);
      }
      const rerankEvent = events.find((event) => event.stage === "rerank");
      expect(rerankEvent).toMatchObject({
        stage: "rerank",
        status: "ok",
        candidates: 2,
        retries: 0,
      });
      const serializedEvents = JSON.stringify(events);
      expect(serializedEvents).not.toContain("Rerank Doc");
      expect(serializedEvents).not.toContain("alpha");
      expect(serializedEvents).not.toContain("rk-secret-token");
      expect(serializedEvents).not.toContain(url);
    } finally {
      await server.close();
    }
  });

  it("caps same-table table_row hits and keeps a text anchor plus its neighbor", async () => {
    const server = new FakeRerankServer();
    const { url } = await server.start();
    try {
      const document = makeDocument("doc-tablediversity1", "Table Diversity Doc", {
        filename: "table-diversity.pdf",
        sourcePath: "/docs/table-diversity.pdf",
      });
      const rows = [1, 2, 3, 4].map((rowIndex) =>
        makeChunk(document.id, rowIndex - 1, `alpha table row ${rowIndex} value ${rowIndex}`, {
          chunkType: "table_row",
          sectionPath: ["Main", "Metrics"],
          tableId: "t-shared",
          rowIndex,
          cellIds: [`cell-${rowIndex}`],
        }),
      );
      const anchor = makeChunk(document.id, 4, "alpha text anchor explains the rule", {
        embeddingText: "alpha",
        sectionPath: ["Main"],
      });
      const neighbor = makeChunk(document.id, 5, "neighbor context with the missing detail", {
        embeddingText: "other",
        sectionPath: ["Main"],
      });
      await commitDoc(document, [...rows, anchor, neighbor]);
      server.scoreForText = (text) => {
        if (text.includes("table row 1")) return 0.99;
        if (text.includes("table row 2")) return 0.98;
        if (text.includes("table row 3")) return 0.97;
        if (text.includes("table row 4")) return 0.96;
        if (text.includes("text anchor")) return 0.5;
        return 0.1;
      };
      const client = makeRerankClient(url, { maxCandidates: 10, maxTextChars: 400 });
      const pipeline = makePipeline({ rerankClient: client, rerankEnabled: true });

      const result = await pipeline.search("alpha", { topK: 3 });
      const hitIds = result.hits.map((hit) => hit.citation.chunkId);
      expect(hitIds).toEqual([rows[0]?.id, rows[1]?.id, anchor.id]);
      expect(result.hits.filter((hit) => hit.chunkType === "table_row")).toHaveLength(2);
      expect(result.hits.find((hit) => hit.citation.chunkId === anchor.id)?.rank).toBe(3);
      const contextIds = result.context.map((item) => item.citation.chunkId);
      expect(contextIds).toEqual(
        expect.arrayContaining([rows[0]?.id, rows[1]?.id, anchor.id, neighbor.id]),
      );
      const relation = result.context.find(
        (item) => item.citation.chunkId === neighbor.id,
      )?.relation;
      expect(relation).toEqual({
        kind: "neighbor_chunk",
        anchorChunkId: anchor.id,
        anchorRank: 3,
      });
    } finally {
      await server.close();
    }
  });

  it("normalizes rerank query/text and includes filename when budget allows", async () => {
    const server = new FakeRerankServer();
    const { url } = await server.start();
    try {
      const document = makeDocument("doc-rerankfmt0001", "Rerank Doc", {
        filename: "report-v2.pdf",
        sourcePath: "/docs/report-v2.pdf",
      });
      const chunks = [makeChunk(document.id, 0, "content body")];
      await commitDoc(document, chunks);
      server.scoreForText = () => 0.5;
      const client = makeRerankClient(url, { maxCandidates: 2, maxTextChars: 200 });
      const pipeline = makePipeline({ rerankClient: client, rerankEnabled: true });

      await pipeline.search("Alpha   2024");

      const request = server.requests[0];
      expect(request?.body).toMatchObject({ query: "Alpha 2024" });
      const texts = (request?.body as { texts?: string[] } | undefined)?.texts ?? [];
      expect(texts).toHaveLength(1);
      expect(texts[0]).toContain("report-v2");
      expect(texts[0]).toContain("Rerank Doc");
      expect(texts[0]).toContain("content body");
    } finally {
      await server.close();
    }
  });

  it("applies coverage-gated rerank texts and always includes metadata for exact identifiers", async () => {
    const server = new FakeRerankServer();
    const { url } = await server.start();
    try {
      const document = makeDocument("doc-rerankpolicy1", "Meta Doc", {
        filename: "meta.pdf",
        sourcePath: "/docs/meta.pdf",
      });
      const highCoverage = makeChunk(document.id, 0, "alpha 2024 high coverage body", {
        sectionPath: ["Sec", "Sub"],
      });
      const lowCoverage = makeChunk(document.id, 1, "unrelated low coverage body", {
        sectionPath: ["Sec", "Sub"],
      });
      await commitDoc(document, [highCoverage, lowCoverage]);
      server.scoreForText = () => 0.5;
      const client = makeRerankClient(url, { maxCandidates: 2, maxTextChars: 400 });
      const pipeline = makePipeline({ rerankClient: client, rerankEnabled: true });

      await pipeline.search("alpha 2024", { topK: 2 });
      const semanticTexts =
        (server.requests[0]?.body as { texts?: string[] } | undefined)?.texts ?? [];
      expect(semanticTexts.sort()).toEqual(
        [
          "alpha 2024 high coverage body",
          "Meta Doc\nmeta.pdf\nSec\nSub\nunrelated low coverage body",
        ].sort(),
      );

      await pipeline.search("YD/T 1258.3-2009 alpha", { topK: 2 });
      const exactTexts =
        (server.requests[1]?.body as { texts?: string[] } | undefined)?.texts ?? [];
      expect(exactTexts).toHaveLength(2);
      for (const text of exactTexts) {
        expect(text).toContain("Meta Doc");
        expect(text).toContain("meta.pdf");
        expect(text).toContain("Sec");
        expect(text).toContain("Sub");
      }
    } finally {
      await server.close();
    }
  });

  it("dedupes table_row heading metadata already present in the rerank candidate content", async () => {
    const server = new FakeRerankServer();
    const { url } = await server.start();
    try {
      const document = makeDocument("doc-reranktable01", "Meta Doc", {
        filename: "meta.pdf",
        sourcePath: "/docs/meta.pdf",
      });
      const row = makeChunk(document.id, 0, "Heading Line\nalpha body", {
        chunkType: "table_row",
        sectionPath: ["Sec", "Heading Line"],
        tableId: "t-1",
        rowIndex: 1,
        cellIds: ["cell-1"],
      });
      const text = makeChunk(document.id, 1, "Heading Line\nbeta body", {
        sectionPath: ["Sec", "Heading Line"],
      });
      await commitDoc(document, [row, text]);
      server.scoreForText = () => 0.5;
      const client = makeRerankClient(url, { maxCandidates: 2, maxTextChars: 400 });
      const pipeline = makePipeline({ rerankClient: client, rerankEnabled: true });

      await pipeline.search("alpha beta gamma delta missing");

      const texts = (server.requests[0]?.body as { texts?: string[] } | undefined)?.texts ?? [];
      const rowText = texts.find((value) => value.includes("alpha body")) ?? "";
      const textText = texts.find((value) => value.includes("beta body")) ?? "";
      expect(rowText.match(/Heading Line/g)).toHaveLength(1);
      expect(rowText).toBe("Meta Doc\nmeta.pdf\nSec\nHeading Line\nalpha body");
      expect(textText.match(/Heading Line/g)).toHaveLength(2);
    } finally {
      await server.close();
    }
  });

  it("uses the default candidate depth of 64 for retrieval and rerank pools", async () => {
    const server = new FakeRerankServer();
    const { url } = await server.start();
    try {
      const document = makeDocument("doc-depthdefault1", "Depth Doc");
      const chunks = Array.from({ length: 70 }, (_, index) =>
        makeChunk(document.id, index, `alpha default candidate ${index}`),
      );
      await commitDoc(document, chunks);
      server.scoreForText = () => 0.5;
      const client = makeRerankClient(url);
      const pipeline = makePipeline({ rerankClient: client, rerankEnabled: true });

      const result = await pipeline.search("alpha", { topK: 5 });
      const texts = (server.requests[0]?.body as { texts?: string[] } | undefined)?.texts ?? [];
      expect(texts).toHaveLength(64);
      expect(vectorStore.calls.search[0]?.topK).toBe(64);
      expect(result.hits).toHaveLength(5);
    } finally {
      await server.close();
    }
  });

  it("respects rerank resolution flags and validates options", async () => {
    const server = new FakeRerankServer();
    const { url } = await server.start();
    try {
      const document = makeDocument("doc-rerankflags001");
      await commitDoc(document, [makeChunk(document.id, 0, "alpha chunk")]);
      const client = makeRerankClient(url);

      const unconfigured = makePipeline();
      await expect(unconfigured.search("alpha", { rerank: true })).rejects.toMatchObject({
        name: "InvalidArgumentError",
        code: "rerank_not_configured",
      });
      expect(server.requests).toHaveLength(0);

      const disabledByConfig = makePipeline({ rerankClient: client, rerankEnabled: false });
      await expect(disabledByConfig.search("alpha", { rerank: true })).rejects.toMatchObject({
        name: "InvalidArgumentError",
        code: "rerank_disabled",
      });
      const skippedEvents: Array<Record<string, unknown>> = [];
      const disabledResult = await disabledByConfig.search("alpha", {
        onTrace: (event) => skippedEvents.push({ ...event }),
      });
      expect(disabledResult.hits).toHaveLength(1);
      expect(server.requests).toHaveLength(0);
      expect(skippedEvents.find((event) => event.stage === "rerank")).toMatchObject({
        status: "skipped",
        code: "disabled",
      });

      const enabled = makePipeline({ rerankClient: client, rerankEnabled: true });
      const perSearchDisabledEvents: Array<Record<string, unknown>> = [];
      const perSearchDisabled = await enabled.search("alpha", {
        rerank: false,
        onTrace: (event) => perSearchDisabledEvents.push({ ...event }),
      });
      expect(perSearchDisabled.hits[0]?.scores?.rerank).toBeUndefined();
      expect(server.requests).toHaveLength(0);
      expect(perSearchDisabledEvents.find((event) => event.stage === "rerank")).toMatchObject({
        status: "skipped",
        code: "disabled",
      });

      for (const invalid of [
        { rerank: "yes" as unknown as boolean },
        { rerank: null as unknown as boolean },
        { onTrace: "nope" as unknown as () => void },
        { onTrace: null as unknown as () => void },
      ]) {
        await expect(enabled.search("alpha", invalid)).rejects.toBeInstanceOf(InvalidArgumentError);
      }
      expect(server.requests).toHaveLength(0);
    } finally {
      await server.close();
    }
  });

  it("skips rerank when candidates are empty and traces the skip", async () => {
    const server = new FakeRerankServer();
    const { url } = await server.start();
    try {
      const document = makeDocument("doc-rerankempty001");
      await commitDoc(document, [makeChunk(document.id, 0, "alpha chunk")]);
      const client = makeRerankClient(url);
      const pipeline = makePipeline({ rerankClient: client, rerankEnabled: true });
      const events: Array<Record<string, unknown>> = [];
      const result = await pipeline.search("alpha", {
        filters: { documentIds: ["doc-missing"] },
        onTrace: (event) => events.push({ ...event }),
      });
      expect(result.hits).toEqual([]);
      expect(result.context).toEqual([]);
      expect(server.requests).toHaveLength(0);
      expect(events.find((event) => event.stage === "rerank")).toMatchObject({
        status: "skipped",
        code: "no_candidates",
      });
      expect(events.find((event) => event.stage === "embed")?.status).toBe("skipped");
    } finally {
      await server.close();
    }
  });

  it("fails fast with RerankError after bounded retries and emits an error trace before throwing", async () => {
    const server = new FakeRerankServer({
      handler: () => ({ status: 503, json: { error: "upstream unavailable" } }),
    });
    const { url } = await server.start();
    try {
      const document = makeDocument("doc-rerankfail0001");
      await commitDoc(document, [makeChunk(document.id, 0, "alpha chunk")]);
      const client = makeRerankClient(url);
      const pipeline = makePipeline({ rerankClient: client, rerankEnabled: true });
      const events: Array<Record<string, unknown>> = [];
      let caught: unknown;
      try {
        await pipeline.search("alpha", { onTrace: (event) => events.push({ ...event }) });
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(RerankError);
      const rerankError = caught as RerankError;
      expect(rerankError.code).toBe("http_error");
      expect(rerankError.retryable).toBe(true);
      expect(rerankError.status).toBe(503);
      expect(rerankError.attempts).toBe(3);
      expect(server.requests).toHaveLength(3);
      const errorEvent = events.find((event) => event.stage === "rerank");
      expect(errorEvent).toMatchObject({
        stage: "rerank",
        status: "error",
        code: "http_error",
        retries: 2,
      });
    } finally {
      await server.close();
    }
  });

  it("does not retry invalid rerank responses and throws RerankError", async () => {
    const server = new FakeRerankServer({
      handler: () => ({
        status: 200,
        json: [
          { index: 0, score: 0.5 },
          { index: 0, score: 0.6 },
        ],
      }),
    });
    const { url } = await server.start();
    try {
      const document = makeDocument("doc-rerankinvalid1");
      await commitDoc(document, [
        makeChunk(document.id, 0, "alpha one"),
        makeChunk(document.id, 1, "alpha two"),
      ]);
      const client = makeRerankClient(url);
      const pipeline = makePipeline({ rerankClient: client, rerankEnabled: true });
      const events: Array<Record<string, unknown>> = [];
      const error = await pipeline
        .search("alpha", { onTrace: (event) => events.push({ ...event }) })
        .catch((caught: unknown) => caught);
      expect(error).toBeInstanceOf(RerankError);
      expect((error as RerankError).code).toBe("invalid_response");
      expect((error as RerankError).retryable).toBe(false);
      expect((error as RerankError).attempts).toBe(1);
      expect(server.requests).toHaveLength(1);
      expect(events.find((event) => event.stage === "rerank")).toMatchObject({
        status: "error",
        code: "invalid_response",
        retries: 0,
      });
    } finally {
      await server.close();
    }
  });

  it("isolates onTrace callback exceptions and logs a sanitized single-line warning", async () => {
    const document = makeDocument("doc-tracecallback01", "Secret Doc Title");
    await commitDoc(document, [makeChunk(document.id, 0, "alpha body text")]);
    const stderrSpy = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    const pipeline = makePipeline();
    const result = await pipeline.search("alpha", {
      onTrace: () => {
        throw new Error("callback boom");
      },
    });
    expect(result.hits).toHaveLength(1);
    expect(stderrSpy).toHaveBeenCalled();
    const logged = stderrSpy.mock.calls.map((call) => String(call[0])).join("");
    expect(logged).toContain("[ayaka-rag retrieval]");
    expect(logged).toContain("callback boom");
    expect(logged).not.toContain("Secret Doc Title");
    expect(logged).not.toContain("alpha");
    for (const line of logged.trim().split("\n")) {
      expect(line.length).toBeLessThanOrEqual(500);
    }
  });

  it("isolates rejected async onTrace callbacks without unhandled rejections", async () => {
    const document = makeDocument("doc-traceasync001", "Secret Doc Title");
    await commitDoc(document, [makeChunk(document.id, 0, "alpha body text")]);
    const stderrSpy = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown): void => {
      unhandled.push(reason);
    };
    process.on("unhandledRejection", onUnhandled);
    try {
      const pipeline = makePipeline();
      const result = await pipeline.search("alpha", {
        onTrace: async () => {
          throw new Error("async callback boom");
        },
      });
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(result.hits).toHaveLength(1);
      expect(unhandled).toEqual([]);
      const logged = stderrSpy.mock.calls.map((call) => String(call[0])).join("");
      expect(logged).toContain("[ayaka-rag retrieval]");
      expect(logged).toContain("async callback boom");
      for (const line of logged.trim().split("\n")) {
        expect(line.length).toBeLessThanOrEqual(500);
      }
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });

  it("includes canonical neighbors at default topK=10 within the context chunk budget", async () => {
    const document = makeDocument("doc-neighbordefault1");
    const chunks = Array.from({ length: 11 }, (_, index) =>
      makeChunk(document.id, index, `alpha chunk ${index}`, {
        embeddingText: "alpha",
      }),
    );
    await commitDoc(document, chunks);
    const result = await makePipeline({ defaultTopK: 10 }).search("alpha");
    expect(result.hits).toHaveLength(10);
    expect(result.context.length).toBeGreaterThan(10);
    const neighbor = result.context.find((item) => item.relation !== undefined);
    expect(neighbor?.relation?.kind).toBe("neighbor_chunk");
    expect(neighbor?.rank).toBe(10);
  });

  it("validates projection compatibility on search and flags stale manifests", async () => {
    const document = makeDocument("doc-stale000000001");
    await commitDoc(document, [makeChunk(document.id, 0, "alpha body")]);
    const pipeline = makePipeline();
    const ok = await pipeline.search("alpha");
    expect(ok.contractVersion).toBe("4");
    expect(ok).not.toHaveProperty("trace");
    expect(ok).not.toHaveProperty("rerankFallback");

    const row = db.prepare("SELECT manifest_json FROM index_manifest WHERE id = 1").get() as {
      manifest_json: string;
    };
    const manifest = JSON.parse(row.manifest_json) as Record<string, unknown>;
    delete manifest.projections;
    db.prepare("UPDATE index_manifest SET manifest_json = ? WHERE id = 1").run(
      JSON.stringify(manifest),
    );
    const events: Array<Record<string, unknown>> = [];
    await expect(
      makePipeline().search("alpha", { onTrace: (event) => events.push({ ...event }) }),
    ).rejects.toBeInstanceOf(IndexNotReadyError);
    const indexError = events.find((event) => event.stage === "index_check");
    expect(indexError).toMatchObject({ status: "error", code: "index_stale" });
    expect(PROJECTION_VERSION).toBe("4");
  });

  it("does not measure time when onTrace is absent and emits skipped stages for empty filters", async () => {
    const document = makeDocument("doc-emptyfilters01");
    await commitDoc(document, [makeChunk(document.id, 0, "alpha body")]);
    const pipeline = makePipeline();
    const result = await pipeline.search("alpha", {
      filters: { documentIds: ["missing"] },
    });
    expect(result).toEqual({
      contractVersion: "4",
      query: "alpha",
      indexVersion: store.getManifest()?.indexVersion,
      hits: [],
      context: [],
    });

    const events: Array<Record<string, unknown>> = [];
    await pipeline.search("alpha", {
      filters: { documentIds: ["missing"] },
      onTrace: (event) => events.push({ ...event }),
    });
    expect(events.map((event) => [event.stage, event.status])).toEqual([
      ["index_check", "ok"],
      ["embed", "skipped"],
      ["lexical", "skipped"],
      ["dense", "skipped"],
      ["fusion", "skipped"],
      ["rerank", "skipped"],
      ["context", "skipped"],
    ]);
    expect(events.find((event) => event.stage === "rerank")?.code).toBe("not_configured");
  });

  it("exposes table/image chunk types in evidence items and respects types", async () => {
    const document = makeDocument("doc-types000000001");
    const imageChunk = makeChunk(document.id, 0, "alpha figure caption", {
      chunkType: "image" as ChunkType,
      metadata: {
        binding: "fallback_image",
        linkedFigureIds: ["fig-1"],
        media: [{ figureId: "fig-1", blockId: "b-img", page: 1, kind: "image" }],
      },
    });
    const textChunk = makeChunk(document.id, 1, "alpha plain text");
    await commitDoc(document, [imageChunk, textChunk]);
    const result = await makePipeline().search("alpha", { filters: { chunkTypes: ["image"] } });
    expect(result.hits.map((hit) => hit.citation.chunkId)).toEqual([imageChunk.id]);
    expect(result.hits[0]?.chunkType).toBe("image");
    expect(result.hits[0]?.citation.media?.[0]?.figureId).toBe("fig-1");

    const relation: EvidenceRelation = {
      kind: "neighbor_chunk",
      anchorChunkId: "a",
      anchorRank: 1,
    };
    expect(relation.kind).toBe("neighbor_chunk");
  });

  it("marks truncated chunk and binding evidence items without setting the flag otherwise", async () => {
    const document = makeDocument("doc-truncated000001");
    const truncatedText = makeChunk(document.id, 0, "alpha truncated text projection", {
      metadata: { truncated: true },
    });
    const truncatedTable = makeChunk(document.id, 1, "alpha truncated table projection", {
      chunkType: "table_row",
      tableId: "t-truncated",
      rowIndex: 1,
      cellIds: ["c1"],
      headerPath: ["H"],
      metadata: { truncated: true },
    });
    const truncatedImage = makeChunk(document.id, 2, "alpha truncated binding projection", {
      chunkType: "image",
      metadata: {
        binding: "fallback_image",
        truncatedBinding: true,
        media: [{ figureId: "fig-1", blockId: "b-img", page: 1, kind: "image" }],
      },
    });
    const plain = makeChunk(document.id, 3, "alpha plain projection");
    await commitDoc(document, [truncatedText, truncatedTable, truncatedImage, plain]);

    const result = await makePipeline().search("alpha", { topK: 5 });
    const byId = new Map(result.hits.map((hit) => [hit.citation.chunkId, hit]));
    expect(byId.get(truncatedText.id)?.truncated).toBe(true);
    expect(byId.get(truncatedTable.id)?.truncated).toBe(true);
    expect(byId.get(truncatedImage.id)?.truncated).toBe(true);
    expect(byId.get(plain.id)).not.toHaveProperty("truncated");
    expect(Object.keys(plain)).not.toContain("truncated");
  });

  it("expands immediate previous-section text neighbors while keeping same-section neighbors", async () => {
    const document = makeDocument("doc-sectionnb0001");
    const chunks = [
      makeChunk(document.id, 0, "outside section before", {
        sectionPath: ["Other"],
      }),
      makeChunk(document.id, 1, "alpha anchor in main", {
        sectionPath: ["Main"],
      }),
      makeChunk(document.id, 2, "inside section after", {
        sectionPath: ["Main"],
      }),
    ];
    await commitDoc(document, chunks);

    const result = await makePipeline().search("alpha", { topK: 1 });
    expect(result.hits.map((hit) => hit.citation.chunkId)).toEqual([chunks[1]?.id]);
    expect(result.context.map((item) => item.citation.chunkId)).toEqual([
      chunks[1]?.id,
      chunks[0]?.id,
      chunks[2]?.id,
    ]);
    const neighbors = result.context.filter((item) => item.relation !== undefined);
    expect(neighbors.map((item) => item.citation.chunkId)).toEqual([chunks[0]?.id, chunks[2]?.id]);
    for (const neighbor of neighbors) {
      expect(neighbor.relation?.kind).toBe("neighbor_chunk");
      expect(neighbor.relation?.anchorChunkId).toBe(chunks[1]?.id);
    }
  });

  it("does not expand neighbors across text, table, and image projection boundaries", async () => {
    const textDocument = makeDocument("doc-textboundary1");
    const textChunks = [
      makeChunk(textDocument.id, 0, "alpha anchor text", { sectionPath: ["Main"] }),
      makeChunk(textDocument.id, 1, "beta table schema", {
        chunkType: "table_schema",
        tableId: "t-boundary",
        rowIndex: null,
        sectionPath: ["Main"],
      }),
      makeChunk(textDocument.id, 2, "gamma table cell", {
        chunkType: "table_cell",
        tableId: "t-boundary",
        rowIndex: 1,
        cellIds: ["c1"],
        sectionPath: ["Main"],
      }),
      makeChunk(textDocument.id, 3, "delta image fallback", {
        chunkType: "image",
        sectionPath: ["Main"],
      }),
    ];
    await commitDoc(textDocument, textChunks);
    const textResult = await makePipeline().search("alpha", { topK: 1 });
    expect(textResult.hits.map((hit) => hit.citation.chunkId)).toEqual([textChunks[0]?.id]);
    expect(textResult.context.map((item) => item.citation.chunkId)).toEqual([textChunks[0]?.id]);

    const tableDocument = makeDocument("doc-tableboundary");
    const tableChunks = [
      makeChunk(tableDocument.id, 0, "alpha table schema anchor", {
        chunkType: "table_schema",
        tableId: "t-one",
        rowIndex: null,
        sectionPath: ["Main"],
      }),
      makeChunk(tableDocument.id, 1, "neighbor text chunk", { sectionPath: ["Main"] }),
    ];
    await commitDoc(tableDocument, tableChunks);
    const tableResult = await makePipeline().search("alpha", {
      filters: { documentIds: [tableDocument.id] },
      topK: 1,
    });
    expect(tableResult.hits.map((hit) => hit.citation.chunkId)).toEqual([tableChunks[0]?.id]);
    expect(tableResult.context.map((item) => item.citation.chunkId)).toEqual([tableChunks[0]?.id]);

    const imageDocument = makeDocument("doc-imageboundary");
    const imageChunks = [
      makeChunk(imageDocument.id, 0, "alpha fallback image anchor", {
        chunkType: "image",
        sectionPath: ["Main"],
      }),
      makeChunk(imageDocument.id, 1, "neighbor text chunk", { sectionPath: ["Main"] }),
    ];
    await commitDoc(imageDocument, imageChunks);
    const imageResult = await makePipeline().search("alpha", {
      filters: { documentIds: [imageDocument.id] },
      topK: 1,
    });
    expect(imageResult.hits.map((hit) => hit.citation.chunkId)).toEqual([imageChunks[0]?.id]);
    expect(imageResult.context.map((item) => item.citation.chunkId)).toEqual([imageChunks[0]?.id]);
  });
});
