import {
  AyakaRagError,
  type Document,
  IndexNotReadyError,
  InvalidArgumentError,
  type MediaAsset,
  type SearchResult,
  type Table,
  type TableCell,
} from "@ayaka-rag/core";
import { describe, expect, it, vi } from "vitest";
import {
  createRagTools,
  RAG_TOOL_NAMES,
  type RagTools,
  type RagToolsSource,
} from "../src/index.js";

function makeDocument(overrides: Partial<Document> = {}): Document {
  return {
    id: "doc-1",
    version: 1,
    sourcePath: "/docs/a.pdf",
    sourceHash: "hash",
    filename: "a.pdf",
    title: "Doc",
    pageCount: 1,
    parserVersion: "parser-1",
    createdAt: "2027-01-01T00:00:00Z",
    userMetadata: {},
    ...overrides,
  };
}

function makeTableResult(): { table: Table; cells: TableCell[] } {
  const table: Table = {
    id: "t-1",
    blockId: "b-1",
    documentId: "doc-1",
    pageIndex: 1,
    bbox: null,
    caption: "Caption",
    footnotes: [],
    nRows: 1,
    nCols: 1,
    headerRows: 1,
    headerCols: 1,
    html: "<table></table>",
    markdown: "| A |",
    unit: "",
    scale: 1,
  };
  const cell: TableCell = {
    id: "tc-1",
    tableId: "t-1",
    documentId: "doc-1",
    rowIndex: 0,
    colIndex: 0,
    rowSpan: 1,
    colSpan: 1,
    text: "A",
    isHeader: true,
    rowHeaderPath: [],
    colHeaderPath: [],
    normalizedText: "",
    numberValue: null,
    unit: "",
    scale: 1,
  };
  return { table, cells: [cell] };
}

function makeSearchResult(): SearchResult {
  return {
    contractVersion: "5",
    query: "alpha",
    indexVersion: "idx-1",
    hits: [],
    context: [],
  };
}

function createStubRag() {
  const search = vi.fn(async () => makeSearchResult());
  const getDocument = vi.fn(async (documentId: string) =>
    documentId === "doc-1" ? makeDocument() : null,
  );
  const getTable = vi.fn(async (tableId: string) => (tableId === "t-1" ? makeTableResult() : null));
  const getMedia = vi.fn(
    async (documentId: string, assetName: string): Promise<MediaAsset | null> =>
      documentId === "doc-1" && assetName === "fig.png"
        ? {
            documentId,
            name: assetName,
            mimeType: "image/png",
            data: new Uint8Array([0, 1, 2, 255]),
          }
        : null,
  );
  const rag: RagToolsSource = { search, getDocument, getTable, getMedia };
  return { rag, search, getDocument, getTable, getMedia };
}

describe("createRagTools", () => {
  it("exposes the four read-only tools with strict JSON schemas and annotations", () => {
    const { rag } = createStubRag();
    const tools = createRagTools(rag);
    expect(Object.keys(tools)).toEqual([...RAG_TOOL_NAMES]);
    expect(RAG_TOOL_NAMES).toEqual(["search", "get_document", "get_table", "get_media"]);

    for (const name of RAG_TOOL_NAMES) {
      const tool = tools[name];
      expect(tool.name).toBe(name);
      expect(tool.description.trim().length).toBeGreaterThan(0);
      expect(tool.inputSchema).toMatchObject({
        type: "object",
        additionalProperties: false,
      });
      expect(tool.inputSchema.required?.length ?? 0).toBeGreaterThan(0);
      expect(tool.annotations).toEqual({
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      });
    }
    expect(tools.search.inputSchema.required).toEqual(["query"]);
    expect(Object.keys(tools.search.inputSchema.properties).sort()).toEqual(
      ["filters", "maxContextChars", "query", "rerank", "topK"].sort(),
    );
    expect(tools.search.inputSchema.properties.topK).toMatchObject({
      type: "integer",
      minimum: 1,
      maximum: 100,
    });
    expect(tools.search.inputSchema.properties.filters).toMatchObject({
      type: "object",
      additionalProperties: false,
    });
    const filtersSchema = tools.search.inputSchema.properties.filters as {
      properties: Record<string, unknown>;
    };
    expect(filtersSchema.properties.chunkTypes).toMatchObject({
      type: "array",
      items: { enum: ["text", "table_row", "table_cell", "table_schema", "image"] },
    });
    expect(filtersSchema.properties.metadata).toMatchObject({
      type: "object",
      minProperties: 1,
      maxProperties: 32,
      propertyNames: { pattern: "^[A-Za-z0-9_.-]{1,64}$" },
    });
    expect(tools.get_document.inputSchema.required).toEqual(["documentId"]);
    expect(tools.get_table.inputSchema.required).toEqual(["tableId"]);
    expect(tools.get_media.inputSchema.required).toEqual(["documentId", "assetName"]);
  });

  it("fails fast when the source does not expose all read-only methods", () => {
    const { rag } = createStubRag();
    for (const invalid of [
      null,
      undefined,
      {},
      { search: rag.search, getDocument: rag.getDocument, getTable: rag.getTable },
      {
        search: rag.search,
        getDocument: rag.getDocument,
        getTable: rag.getTable,
        getMedia: null,
      },
    ]) {
      expect(() => createRagTools(invalid as never)).toThrow(InvalidArgumentError);
    }
  });

  it("never touches write or other non-read methods on the Rag source", async () => {
    const { rag } = createStubRag();
    const allowed = new Set(["search", "getDocument", "getTable", "getMedia"]);
    const guarded = new Proxy(rag, {
      get(target, property, receiver) {
        if (typeof property === "string" && !allowed.has(property)) {
          throw new Error(`unexpected Rag property access: ${property}`);
        }
        return Reflect.get(target, property, receiver);
      },
    });
    const tools = createRagTools(guarded);
    await tools.search.execute({ query: "alpha" });
    await tools.get_document.execute({ documentId: "doc-1" });
    await tools.get_table.execute({ tableId: "t-1" });
    await tools.get_media.execute({ documentId: "doc-1", assetName: "fig.png" });
  });

  it("maps search input and returns the SearchResult unchanged", async () => {
    const { rag, search } = createStubRag();
    const expected = makeSearchResult();
    search.mockResolvedValueOnce(expected);
    const tools = createRagTools(rag);
    const controller = new AbortController();
    const result = await tools.search.execute(
      {
        query: "alpha",
        topK: 5,
        maxContextChars: 1200,
        rerank: false,
        filters: { documentIds: ["doc-1"], metadata: { tenant: "acme" } },
      },
      { signal: controller.signal },
    );
    expect(result).toBe(expected);
    expect(search).toHaveBeenCalledWith("alpha", {
      topK: 5,
      maxContextChars: 1200,
      rerank: false,
      filters: { documentIds: ["doc-1"], metadata: { tenant: "acme" } },
      signal: controller.signal,
    });

    search.mockClear();
    await tools.search.execute({ query: "just a query" });
    expect(search).toHaveBeenCalledWith("just a query", {});
  });

  it("rejects invalid tool inputs before calling the core facade", async () => {
    const { rag, search, getDocument, getTable, getMedia } = createStubRag();
    const tools = createRagTools(rag);
    const invalidSearch: unknown[] = [
      null,
      [],
      "query",
      {},
      { query: "" },
      { query: "   " },
      { query: 1 },
      { query: "q", unknown: true },
      { query: "q", topK: 0 },
      { query: "q", topK: 101 },
      { query: "q", topK: 1.5 },
      { query: "q", topK: "5" },
      { query: "q", maxContextChars: 0 },
      { query: "q", maxContextChars: 1.5 },
      { query: "q", rerank: "yes" },
      { query: "q", filters: [] },
      { query: "q", filters: "bad" },
    ];
    for (const input of invalidSearch) {
      await expect(tools.search.execute(input as never)).rejects.toBeInstanceOf(
        InvalidArgumentError,
      );
    }
    expect(search).not.toHaveBeenCalled();

    for (const input of [
      null,
      {},
      { documentId: "" },
      { documentId: "   " },
      { documentId: 1 },
      { documentId: "d", extra: 1 },
    ]) {
      await expect(tools.get_document.execute(input as never)).rejects.toBeInstanceOf(
        InvalidArgumentError,
      );
    }
    expect(getDocument).not.toHaveBeenCalled();

    for (const input of [
      null,
      {},
      { tableId: "" },
      { tableId: 1 },
      { tableId: "t", extra: true },
    ]) {
      await expect(tools.get_table.execute(input as never)).rejects.toBeInstanceOf(
        InvalidArgumentError,
      );
    }
    expect(getTable).not.toHaveBeenCalled();

    for (const input of [
      null,
      {},
      { documentId: "doc-1" },
      { assetName: "fig.png" },
      { documentId: "", assetName: "fig.png" },
      { documentId: "doc-1", assetName: " " },
      { documentId: "doc-1", assetName: "fig.png", extra: 1 },
    ]) {
      await expect(tools.get_media.execute(input as never)).rejects.toBeInstanceOf(
        InvalidArgumentError,
      );
    }
    expect(getMedia).not.toHaveBeenCalled();
  });

  it("validates execution options and signal before calling the core facade", async () => {
    const { rag, search, getDocument } = createStubRag();
    const tools = createRagTools(rag);
    await expect(
      tools.search.execute({ query: "q" }, { signal: "bad" as unknown as AbortSignal }),
    ).rejects.toBeInstanceOf(InvalidArgumentError);
    await expect(tools.search.execute({ query: "q" }, null as never)).rejects.toBeInstanceOf(
      InvalidArgumentError,
    );
    await expect(
      tools.get_document.execute({ documentId: "doc-1" }, { signal: 1 as unknown as AbortSignal }),
    ).rejects.toBeInstanceOf(InvalidArgumentError);
    expect(search).not.toHaveBeenCalled();
    expect(getDocument).not.toHaveBeenCalled();

    const controller = new AbortController();
    await tools.search.execute({ query: "q" }, { signal: controller.signal });
    expect(search).toHaveBeenCalledWith("q", { signal: controller.signal });
    await tools.get_document.execute({ documentId: "doc-1" }, { signal: controller.signal });
    expect(getDocument).toHaveBeenCalledWith("doc-1");
  });

  it("maps get_document, get_table and get_media outputs and preserves null", async () => {
    const { rag } = createStubRag();
    const tools: RagTools = createRagTools(rag);
    await expect(tools.get_document.execute({ documentId: "doc-1" })).resolves.toEqual(
      makeDocument(),
    );
    await expect(tools.get_document.execute({ documentId: "missing" })).resolves.toBeNull();
    await expect(tools.get_table.execute({ tableId: "t-1" })).resolves.toEqual(makeTableResult());
    await expect(tools.get_table.execute({ tableId: "missing" })).resolves.toBeNull();

    const media = await tools.get_media.execute({ documentId: "doc-1", assetName: "fig.png" });
    expect(media).toEqual({
      documentId: "doc-1",
      name: "fig.png",
      mimeType: "image/png",
      byteLength: 4,
      dataBase64: Buffer.from([0, 1, 2, 255]).toString("base64"),
    });
    expect(Array.from(Buffer.from(media?.dataBase64 ?? "", "base64"))).toEqual([0, 1, 2, 255]);
    await expect(
      tools.get_media.execute({ documentId: "doc-1", assetName: "missing.png" }),
    ).resolves.toBeNull();
  });

  it("propagates core validation and runtime errors unchanged", async () => {
    const { rag, search, getMedia } = createStubRag();
    const tools = createRagTools(rag);
    const filterError = new InvalidArgumentError("metadata must not be empty");
    search.mockRejectedValueOnce(filterError);
    await expect(tools.search.execute({ query: "q", filters: { metadata: {} } })).rejects.toBe(
      filterError,
    );

    const notReady = new IndexNotReadyError("index missing", { code: "index_missing" });
    search.mockRejectedValueOnce(notReady);
    await expect(tools.search.execute({ query: "q" })).rejects.toBe(notReady);

    const closed = new AyakaRagError("closed", { code: "closed" });
    getMedia.mockRejectedValueOnce(closed);
    await expect(
      tools.get_media.execute({ documentId: "doc-1", assetName: "fig.png" }),
    ).rejects.toBe(closed);
  });
});
