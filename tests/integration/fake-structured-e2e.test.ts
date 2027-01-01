import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Block, ParseResult, ParserSource } from "../../src/adapters.js";
import { Rag } from "../../src/client.js";
import type { RagConfig } from "../../src/contracts/config.js";
import type { Table, TableCell } from "../../src/contracts/documents.js";
import { makeBlockId, makeFigureId, makeTableCellId, makeTableId } from "../../src/domain/ids.js";
import { NORMALIZER_VERSION } from "../../src/domain/versions.js";
import {
  ConfigError,
  IndexNotReadyError,
  InvalidArgumentError,
  RerankError,
} from "../../src/errors.js";
import { FakeEmbeddingServer } from "../fakes/fake-embedding-server.js";
import { FakeParser } from "../fakes/fake-parser.js";
import { FakeRerankServer } from "../fakes/fake-rerank-server.js";
import { FakeVectorStore } from "../fakes/fake-vector-store.js";

function makeBlock(
  source: ParserSource,
  pageIndex: number,
  orderIndex: number,
  type: string,
  text: string,
  sectionPath: string[],
  metadata: Record<string, unknown> = {},
): Block {
  return {
    id: makeBlockId(source.documentId, pageIndex, orderIndex),
    documentId: source.documentId,
    pageIndex,
    orderIndex,
    type,
    text,
    sectionPath,
    bbox: null,
    level: null,
    metadata,
  };
}

function structuredResult(source: ParserSource): ParseResult {
  const tableId = makeTableId(source.documentId, 1, 2);
  const tableBlock = makeBlock(source, 1, 2, "table", "Metric | Values\nRevenue | $1,000", [
    "Main",
  ]);
  const table: Table = {
    id: tableId,
    blockId: tableBlock.id,
    documentId: source.documentId,
    pageIndex: 1,
    bbox: null,
    caption: "Financial summary",
    footnotes: ["All figures in USD."],
    nRows: 2,
    nCols: 2,
    headerRows: 1,
    headerCols: 1,
    html: "<table></table>",
    markdown: "| Metric | Values |\n|---|---|\n| Revenue | $1,000 |",
    unit: "",
    scale: 1,
  };
  const cells: TableCell[] = [
    {
      id: makeTableCellId(tableId, 0, 0),
      tableId,
      documentId: source.documentId,
      rowIndex: 0,
      colIndex: 0,
      rowSpan: 1,
      colSpan: 1,
      text: "Metric",
      isHeader: true,
      rowHeaderPath: [],
      colHeaderPath: [],
      normalizedText: "",
      numberValue: null,
      unit: "",
      scale: 1,
    },
    {
      id: makeTableCellId(tableId, 0, 1),
      tableId,
      documentId: source.documentId,
      rowIndex: 0,
      colIndex: 1,
      rowSpan: 1,
      colSpan: 1,
      text: "Values",
      isHeader: true,
      rowHeaderPath: [],
      colHeaderPath: [],
      normalizedText: "",
      numberValue: null,
      unit: "",
      scale: 1,
    },
    {
      id: makeTableCellId(tableId, 1, 0),
      tableId,
      documentId: source.documentId,
      rowIndex: 1,
      colIndex: 0,
      rowSpan: 1,
      colSpan: 1,
      text: "Revenue",
      isHeader: true,
      rowHeaderPath: [],
      colHeaderPath: ["Metric"],
      normalizedText: "",
      numberValue: null,
      unit: "",
      scale: 1,
    },
    {
      id: makeTableCellId(tableId, 1, 1),
      tableId,
      documentId: source.documentId,
      rowIndex: 1,
      colIndex: 1,
      rowSpan: 1,
      colSpan: 1,
      text: "$1,000",
      isHeader: false,
      rowHeaderPath: ["Revenue"],
      colHeaderPath: ["Values"],
      normalizedText: "",
      numberValue: null,
      unit: "",
      scale: 1,
    },
  ];
  const boundImage = makeBlock(source, 1, 1, "image", "alpha chart caption", ["Main"], {
    figureId: makeFigureId(source.documentId, 1, 1),
    image_asset: "chart.png",
  });
  const fallbackImage = makeBlock(source, 2, 1, "image", "alpha standalone figure", ["Figures"], {
    figureId: makeFigureId(source.documentId, 2, 1),
    image_asset: "standalone.png",
  });
  return {
    title: "Structured Document",
    pages: [
      { documentId: source.documentId, pageIndex: 1, width: 612, height: 792 },
      { documentId: source.documentId, pageIndex: 2, width: 612, height: 792 },
    ],
    blocks: [
      makeBlock(source, 1, 0, "text", "alpha body text", ["Main"]),
      boundImage,
      tableBlock,
      fallbackImage,
    ],
    tables: [table],
    cells,
    imageAssets: [
      {
        blockId: boundImage.id,
        name: "chart.png",
        mimeType: "image/png",
        data: new Uint8Array([1, 2, 3]),
      },
      {
        blockId: fallbackImage.id,
        name: "standalone.png",
        mimeType: "image/png",
        data: new Uint8Array([4, 5, 6]),
      },
    ],
    parserVersion: "fake-structured-1",
    parserFingerprint: "fake-structured-fp",
    normalizerVersion: NORMALIZER_VERSION,
  };
}

async function submitAndWait(instance: Rag, paths: string | string[]) {
  const handle = await instance.submitDocuments(paths);
  return await handle.wait();
}

describe("fake structured multimodal and rerank end-to-end", () => {
  let tempDir: string;
  let dataDir: string;
  let docPath: string;
  let embeddingServer: FakeEmbeddingServer;
  let embeddingUrl: string;
  let rerankServer: FakeRerankServer;
  let rerankUrl: string;
  let parser: FakeParser;
  let vectorStore: FakeVectorStore;

  beforeEach(async () => {
    tempDir = mkdtempSync(path.join(os.tmpdir(), "ayaka-structured-e2e-"));
    dataDir = path.join(tempDir, "kb");
    const docsDir = path.join(tempDir, "docs");
    mkdirSync(docsDir, { recursive: true });
    docPath = path.join(docsDir, "structured.pdf");
    writeFileSync(docPath, "structured document bytes");
    embeddingServer = new FakeEmbeddingServer({ dimension: 16 });
    const embedding = await embeddingServer.start();
    embeddingUrl = embedding.url;
    rerankServer = new FakeRerankServer();
    const rerank = await rerankServer.start();
    rerankUrl = rerank.url;
    parser = new FakeParser();
    parser.result = structuredResult;
    vectorStore = new FakeVectorStore();
  });

  afterEach(async () => {
    await embeddingServer.close();
    await rerankServer.close();
    rmSync(tempDir, { recursive: true, force: true });
  });

  function baseConfig(overrides: Partial<RagConfig> = {}): RagConfig {
    return {
      dataDir,
      embedding: { endpoint: `${embeddingUrl}/v1/embeddings`, model: "fake-embed" },
      ...overrides,
    };
  }

  it("ingests table and image evidence with media citations, reranks, and fails fast on rerank errors", async () => {
    rerankServer.scoreForText = (text) => (text.includes("standalone") ? 0.9 : 0.1);
    const rag = await Rag.open(
      baseConfig({
        rerank: {
          endpoint: `${rerankUrl}/rerank`,
          apiKey: "rk-e2e-secret",
          model: "bge-reranker-v2",
          timeoutMs: 2_000,
        },
      }),
      { parser, vectorStore },
    );
    try {
      const report = await submitAndWait(rag, docPath);
      expect(report).toMatchObject({ total: 1, ingested: 1, skipped: 0, failed: 0 });
      const item = report.items[0];
      expect(item?.chunkCount).toBe(4);
      expect(item?.documentId).toBeDefined();
      const status = await rag.status();
      expect(status.state).toBe("ready");
      expect(status.counts).toMatchObject({
        documents: 1,
        tables: 1,
        tableCells: 4,
        chunks: 4,
      });
      expect(status).not.toHaveProperty("manifest");
      expect(status).not.toHaveProperty("projectionStats");
      expect(status.configuration.chunkingHash).toBeDefined();
      expect(status.builtAt).not.toBeNull();

      const alpha = await rag.search("alpha", { topK: 5 });
      expect(alpha.contractVersion).toBe("5");
      expect(alpha.hits).toHaveLength(4);
      expect(alpha.hits[0]?.scores?.rerank).toBe(0.9);
      expect(alpha.hits[0]?.scores?.fused).toBeGreaterThan(0);
      const standaloneHit = alpha.hits.find((hit) => hit.chunkType === "image");
      expect(standaloneHit?.citation.media).toEqual([
        {
          figureId: expect.stringMatching(/^fig-/),
          blockId: expect.any(String),
          page: 2,
          kind: "image",
          assetName: "standalone.png",
          mimeType: "image/png",
        },
      ]);
      const boundHit = alpha.hits.find((hit) => hit.chunkType === "text");
      expect(boundHit?.content).toContain("alpha chart caption");
      expect(boundHit?.citation.media).toEqual([
        {
          figureId: expect.stringMatching(/^fig-/),
          blockId: expect.any(String),
          page: 1,
          kind: "image",
          assetName: "chart.png",
          mimeType: "image/png",
        },
      ]);
      expect(alpha.hits[0]?.content).toContain("standalone");

      const rerankRequest = rerankServer.requests.at(-1);
      expect(rerankRequest?.path).toBe("/rerank");
      expect(rerankRequest?.headers.authorization).toBe("Bearer rk-e2e-secret");
      expect(rerankRequest?.body).toMatchObject({
        model: "bge-reranker-v2",
        query: "alpha",
        truncate: true,
      });

      const tableResult = await rag.search("Revenue", { topK: 5 });
      const tableTypes = tableResult.hits.map((hit) => hit.chunkType);
      expect(tableTypes).toEqual(expect.arrayContaining(["table_schema", "table_row"]));
      expect(tableTypes).not.toContain("table_cell");
      const rowHit = tableResult.hits.find((hit) => hit.chunkType === "table_row");
      expect(rowHit?.citation.locator).toMatchObject({
        tableId: expect.stringMatching(/^t-/),
        rowIndex: 1,
        cellIds: expect.arrayContaining([expect.stringMatching(/-r0001c0001$/)]),
      });
      expect(rowHit?.content).toContain("$1,000");

      const imageOnly = await rag.search("alpha", {
        filters: { chunkTypes: ["image"] },
        topK: 5,
      });
      expect(imageOnly.hits.map((hit) => hit.chunkType)).toEqual(["image"]);

      rerankServer.handler = () => ({ status: 500, json: { error: "boom" } });
      const traceEvents: Array<Record<string, unknown>> = [];
      const failure = await rag
        .search("alpha", {
          onTrace: (event) => {
            traceEvents.push({ ...event });
          },
        })
        .catch((caught: unknown) => caught);
      expect(failure).toBeInstanceOf(RerankError);
      expect(failure).toMatchObject({
        code: "http_error",
        retryable: true,
        status: 500,
        attempts: 3,
      });
      expect(traceEvents.find((event) => event.stage === "rerank")).toMatchObject({
        status: "error",
        code: "http_error",
        retries: 2,
      });
    } finally {
      await rag.close();
    }
  });

  it("enforces rerank config and per-search disable semantics, and cleans up on close", async () => {
    const rag = await Rag.open(
      baseConfig({
        rerank: { endpoint: `${rerankUrl}/rerank` },
        retrieval: { rerank: false },
      }),
      { parser, vectorStore },
    );
    try {
      await submitAndWait(rag, docPath);
      const requestsBefore = rerankServer.requests.length;
      const result = await rag.search("alpha", { topK: 5 });
      expect(result.hits).toHaveLength(4);
      expect(rerankServer.requests).toHaveLength(requestsBefore);
      expect(result.hits.every((hit) => hit.scores?.rerank === undefined)).toBe(true);

      await expect(rag.search("alpha", { rerank: true })).rejects.toMatchObject({
        name: "InvalidArgumentError",
        code: "rerank_disabled",
      });
    } finally {
      await rag.close();
    }

    const unconfigured = await Rag.open(baseConfig({ dataDir: path.join(tempDir, "kb2") }), {
      parser,
      vectorStore,
    });
    try {
      await expect(unconfigured.search("alpha", { rerank: true })).rejects.toMatchObject({
        name: "InvalidArgumentError",
        code: "rerank_not_configured",
      });
    } finally {
      await unconfigured.close();
    }
  });

  it("rejects invalid rerank config before creating dataDir and detects legacy manifests as stale", async () => {
    const invalidDir = path.join(tempDir, "kb-invalid");
    await expect(
      Rag.open(
        baseConfig({
          dataDir: invalidDir,
          retrieval: { rerank: true },
        }),
        { parser, vectorStore },
      ),
    ).rejects.toMatchObject({ name: "ConfigError", code: "invalid_config" });
    expect(existsSync(invalidDir)).toBe(false);

    await expect(
      Rag.open(
        baseConfig({
          dataDir: invalidDir,
          rerank: { endpoint: "ftp://invalid.test/rerank" },
        }),
        { parser, vectorStore },
      ),
    ).rejects.toBeInstanceOf(ConfigError);
    expect(existsSync(invalidDir)).toBe(false);

    const rag = await Rag.open(baseConfig(), { parser, vectorStore });
    try {
      await submitAndWait(rag, docPath);
    } finally {
      await rag.close();
    }

    const dbPath = path.join(dataDir, "ayaka.sqlite3");
    const raw = new Database(dbPath);
    try {
      const row = raw.prepare("SELECT manifest_json FROM index_manifest WHERE id = 1").get() as {
        manifest_json: string;
      };
      const manifest = JSON.parse(row.manifest_json) as Record<string, unknown>;
      delete manifest.projections;
      raw
        .prepare("UPDATE index_manifest SET manifest_json = ? WHERE id = 1")
        .run(JSON.stringify(manifest));
    } finally {
      raw.close();
    }

    const reopened = await Rag.open(baseConfig(), { parser, vectorStore });
    try {
      const status = await reopened.status();
      expect(status.state).toBe("not_ready");
      expect(
        status.issues.some(
          (issue) => issue.code === "index_stale" && issue.message.includes("projections"),
        ),
      ).toBe(true);
      await expect(reopened.search("alpha")).rejects.toBeInstanceOf(IndexNotReadyError);
      await expect(reopened.search("alpha")).rejects.toMatchObject({ code: "index_stale" });
      const parseCallsBefore = parser.parseCalls.length;
      await expect(reopened.submitDocuments(docPath)).rejects.toMatchObject({
        code: "index_stale",
      });
      expect(parser.parseCalls).toHaveLength(parseCallsBefore);
      await expect(
        reopened.search("alpha", { rerank: "x" as unknown as boolean }),
      ).rejects.toBeInstanceOf(InvalidArgumentError);
    } finally {
      await reopened.close();
    }
  });

  it("ingests raw table-only documents and keeps textless image-only documents as canonical no_chunks skips", async () => {
    const tablePath = path.join(tempDir, "docs", "table-only.pdf");
    const imagePath = path.join(tempDir, "docs", "image-only.pdf");
    writeFileSync(tablePath, "table only bytes");
    writeFileSync(imagePath, "image only bytes");

    parser.result = (source) => {
      const tableId = makeTableId(source.documentId, 1, 0);
      const tableBlock = makeBlock(source, 1, 0, "table", "Metric | Values\nRevenue | $1,000", [
        "Table",
      ]);
      const table: Table = {
        id: tableId,
        blockId: tableBlock.id,
        documentId: source.documentId,
        pageIndex: 1,
        bbox: null,
        caption: "Raw table",
        footnotes: [],
        nRows: 2,
        nCols: 2,
        headerRows: 1,
        headerCols: 1,
        html: "<table></table>",
        markdown: "| Metric | Values |\n|---|---|\n| Revenue | $1,000 |",
        unit: "",
        scale: 1,
      };
      const cells: TableCell[] = [
        {
          id: makeTableCellId(tableId, 0, 0),
          tableId,
          documentId: source.documentId,
          rowIndex: 0,
          colIndex: 0,
          rowSpan: 1,
          colSpan: 1,
          text: "Metric",
          isHeader: true,
          rowHeaderPath: [],
          colHeaderPath: [],
          normalizedText: "",
          numberValue: null,
          unit: "",
          scale: 1,
        },
        {
          id: makeTableCellId(tableId, 0, 1),
          tableId,
          documentId: source.documentId,
          rowIndex: 0,
          colIndex: 1,
          rowSpan: 1,
          colSpan: 1,
          text: "Values",
          isHeader: true,
          rowHeaderPath: ["Metric"],
          colHeaderPath: [],
          normalizedText: "",
          numberValue: null,
          unit: "",
          scale: 1,
        },
        {
          id: makeTableCellId(tableId, 1, 0),
          tableId,
          documentId: source.documentId,
          rowIndex: 1,
          colIndex: 0,
          rowSpan: 1,
          colSpan: 1,
          text: "Revenue",
          isHeader: true,
          rowHeaderPath: [],
          colHeaderPath: ["Metric"],
          normalizedText: "",
          numberValue: null,
          unit: "",
          scale: 1,
        },
        {
          id: makeTableCellId(tableId, 1, 1),
          tableId,
          documentId: source.documentId,
          rowIndex: 1,
          colIndex: 1,
          rowSpan: 1,
          colSpan: 1,
          text: "$1,000",
          isHeader: false,
          rowHeaderPath: ["Revenue"],
          colHeaderPath: ["Values"],
          normalizedText: "",
          numberValue: null,
          unit: "",
          scale: 1,
        },
      ];
      if (source.filename === "image-only.pdf") {
        return {
          title: "Image Only",
          pages: [{ documentId: source.documentId, pageIndex: 1, width: 100, height: 100 }],
          blocks: [
            makeBlock(source, 1, 0, "image", "   ", ["Figure"], {
              figureId: makeFigureId(source.documentId, 1, 0),
            }),
          ],
          tables: [],
          cells: [],
          imageAssets: [],
          parserVersion: "fake-structured-1",
          parserFingerprint: "fake-structured-fp",
          normalizerVersion: NORMALIZER_VERSION,
        };
      }
      return {
        title: "Table Only",
        pages: [{ documentId: source.documentId, pageIndex: 1, width: 100, height: 100 }],
        blocks: [tableBlock],
        tables: [table],
        cells,
        imageAssets: [],
        parserVersion: "fake-structured-1",
        parserFingerprint: "fake-structured-fp",
        normalizerVersion: NORMALIZER_VERSION,
      };
    };

    const rag = await Rag.open(baseConfig({ dataDir: path.join(tempDir, "kb-special") }), {
      parser,
      vectorStore,
    });
    try {
      const report = await submitAndWait(rag, [tablePath, imagePath]);
      const tableItem = report.items.find((item) => item.path === tablePath);
      const imageItem = report.items.find((item) => item.path === imagePath);
      expect(tableItem).toMatchObject({ status: "ingested", chunkCount: 2 });
      expect(imageItem).toMatchObject({ status: "skipped", chunkCount: 0, reason: "no_chunks" });
      const status = await rag.status();
      expect(status.state).toBe("ready");
      expect(status.counts).toMatchObject({ documents: 2, tables: 1, tableCells: 4, chunks: 2 });
      const tableHit = await rag.search("Revenue $1,000", { topK: 5 });
      expect(tableHit.hits.map((hit) => hit.chunkType)).toEqual(
        expect.arrayContaining(["table_schema", "table_row"]),
      );
      expect(tableHit.hits.map((hit) => hit.chunkType)).not.toContain("table_cell");
    } finally {
      await rag.close();
    }
  });
});
