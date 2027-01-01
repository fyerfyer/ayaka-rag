import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Block, ParseResult, ParserSource } from "../../src/adapters.js";
import { Rag } from "../../src/client.js";
import { makeBlockId, makeChunkId, sha256Hex } from "../../src/domain/ids.js";
import { NORMALIZER_VERSION } from "../../src/domain/versions.js";
import { AyakaRagError } from "../../src/errors.js";
import { FakeEmbeddingServer } from "../fakes/fake-embedding-server.js";
import { FakeParser } from "../fakes/fake-parser.js";
import { FakeVectorStore } from "../fakes/fake-vector-store.js";

function makeBlock(
  source: ParserSource,
  pageIndex: number,
  orderIndex: number,
  type: string,
  text: string,
  sectionPath: string[],
  level: number | null = null,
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
    level,
    metadata: {},
  };
}

function alphaOriginalResult(source: ParserSource): ParseResult {
  return {
    title: "Alpha Document",
    pages: [
      { documentId: source.documentId, pageIndex: 1, width: 612, height: 792 },
      { documentId: source.documentId, pageIndex: 2, width: 612, height: 792 },
    ],
    blocks: [
      makeBlock(source, 1, 0, "heading", "Alpha Overview", ["Alpha Overview"], 1),
      makeBlock(source, 1, 1, "text", "Alpha apples are harvested in autumn.", ["Alpha Overview"]),
      makeBlock(source, 2, 0, "heading", "Storage", ["Alpha Overview", "Storage"], 2),
      makeBlock(
        source,
        2,
        1,
        "text",
        "Apples stay fresh in cool cellars. Reference code RX-2048.",
        ["Alpha Overview", "Storage"],
      ),
      makeBlock(source, 2, 2, "aside", "Page footer", ["Alpha Overview", "Storage"]),
    ],
    tables: [],
    cells: [],
    imageAssets: [],
    parserVersion: "fake-1",
    parserFingerprint: "fake-parser-fingerprint",
    normalizerVersion: NORMALIZER_VERSION,
  };
}

function alphaRevisedResult(source: ParserSource): ParseResult {
  return {
    title: "Alpha Document",
    pages: [{ documentId: source.documentId, pageIndex: 1, width: 612, height: 792 }],
    blocks: [
      makeBlock(source, 1, 0, "heading", "Alpha Revised", ["Alpha Revised"], 1),
      makeBlock(source, 1, 1, "text", "Alpha apples are stored in a new cellar.", [
        "Alpha Revised",
      ]),
    ],
    tables: [],
    cells: [],
    imageAssets: [],
    parserVersion: "fake-1",
    parserFingerprint: "fake-parser-fingerprint",
    normalizerVersion: NORMALIZER_VERSION,
  };
}

function betaResult(source: ParserSource): ParseResult {
  return {
    title: "Beta Document",
    pages: [{ documentId: source.documentId, pageIndex: 1, width: 612, height: 792 }],
    blocks: [
      makeBlock(source, 1, 0, "heading", "Beta Guide", ["Beta Guide"], 1),
      makeBlock(source, 1, 1, "text", "Beta bananas are yellow and sweet.", ["Beta Guide"]),
    ],
    tables: [],
    cells: [],
    imageAssets: [],
    parserVersion: "fake-1",
    parserFingerprint: "fake-parser-fingerprint",
    normalizerVersion: NORMALIZER_VERSION,
  };
}

async function submitAndWait(rag: Rag, paths: string | string[], opts?: { force?: boolean }) {
  const handle = await rag.submitDocuments(paths, opts);
  return await handle.wait();
}

describe("fake end-to-end ingestion and retrieval", () => {
  let tempDir: string;
  let docsDir: string;
  let dataDir: string;
  let server: FakeEmbeddingServer;
  let serverUrl: string;
  let parser: FakeParser;
  let vectorStore: FakeVectorStore;
  let rag: Rag | null = null;
  let alphaRevised = false;

  beforeEach(async () => {
    tempDir = mkdtempSync(path.join(os.tmpdir(), "ayaka-e2e-"));
    docsDir = path.join(tempDir, "docs");
    dataDir = path.join(tempDir, "kb");
    mkdirSync(docsDir, { recursive: true });
    server = new FakeEmbeddingServer({ dimension: 16 });
    const started = await server.start();
    serverUrl = started.url;
    parser = new FakeParser();
    alphaRevised = false;
    parser.result = (source) => {
      if (source.filename === "alpha.pdf") {
        return alphaRevised ? alphaRevisedResult(source) : alphaOriginalResult(source);
      }
      return betaResult(source);
    };
    vectorStore = new FakeVectorStore();
    rag = null;
  });

  afterEach(async () => {
    if (rag !== null) {
      try {
        await rag.close();
      } catch {
        // Preserve the test failure that left the instance open.
      }
      rag = null;
    }
    await server.close();
    rmSync(tempDir, { recursive: true, force: true });
  });

  it("ingests, reports status, searches, filters, skips, replaces, and closes", async () => {
    const alphaBytes = Buffer.from("alpha pdf bytes");
    const betaBytes = Buffer.from("beta pdf bytes");
    const alphaPath = path.join(docsDir, "alpha.pdf");
    const betaPath = path.join(docsDir, "beta.pdf");
    writeFileSync(alphaPath, alphaBytes);
    writeFileSync(betaPath, betaBytes);

    const instance = await Rag.open(
      {
        dataDir,
        language: "en",
        embedding: {
          endpoint: `${serverUrl}/v1/embeddings`,
          model: "fake-embed-model",
          batchSize: 8,
          timeoutMs: 5000,
        },
        ingest: { parseConcurrency: 2, upsertBatchSize: 2 },
      },
      { parser, vectorStore },
    );
    rag = instance;

    expect(server.requests).toHaveLength(0);
    expect(parser.parseCalls).toHaveLength(0);
    expect(parser.fingerprintCalls).toHaveLength(0);
    expect(vectorStore.calls.count).toBe(0);
    expect("asTool" in instance).toBe(false);
    expect((instance as unknown as Record<string, unknown>).asTool).toBeUndefined();

    const report = await submitAndWait(instance, docsDir);
    expect(report.total).toBe(2);
    expect(report.ingested).toBe(2);
    expect(report.skipped).toBe(0);
    expect(report.failed).toBe(0);
    expect(report.items.map((item) => item.path)).toEqual([alphaPath, betaPath]);
    const alphaItem = report.items[0];
    const betaItem = report.items[1];
    if (alphaItem === undefined || betaItem === undefined) throw new Error("expected items");
    expect(alphaItem).toMatchObject({
      filename: "alpha.pdf",
      status: "ingested",
      sourceHash: sha256Hex(alphaBytes),
      pageCount: 2,
      blockCount: 5,
      chunkCount: 2,
      parserVersion: "fake-1",
      cacheHit: false,
    });
    expect(betaItem).toMatchObject({
      filename: "beta.pdf",
      status: "ingested",
      sourceHash: sha256Hex(betaBytes),
      pageCount: 1,
      blockCount: 2,
      chunkCount: 1,
      parserVersion: "fake-1",
      cacheHit: false,
    });
    const alphaDocId = alphaItem.documentId;
    const betaDocId = betaItem.documentId;
    if (alphaDocId === undefined || betaDocId === undefined) {
      throw new Error("expected document IDs");
    }
    expect(report.indexVersion).toMatch(/^[0-9a-f]{32}$/);

    // Each document triggers one embedding request (batch size 8 >= chunk count).
    expect(server.requests).toHaveLength(2);
    for (const request of server.requests) {
      expect(request.path).toBe("/v1/embeddings");
      expect(request.body).toMatchObject({ model: "fake-embed-model" });
      expect(Array.isArray((request.body as { input?: unknown }).input)).toBe(true);
      expect(request.headers["content-type"]).toBe("application/json");
      expect(request.headers.authorization).toBeUndefined();
    }
    const firstRequest = server.requests[0];
    const secondRequest = server.requests[1];
    if (firstRequest === undefined || secondRequest === undefined) {
      throw new Error("expected two embedding requests");
    }
    expect((firstRequest.body as { input: string[] }).input).toHaveLength(2);
    expect((secondRequest.body as { input: string[] }).input).toHaveLength(1);

    const status = await instance.status();
    expect(status.state).toBe("ready");
    expect(status.issues).toEqual([]);
    expect(status.indexVersion).toBe(report.indexVersion);
    expect(status.counts).toEqual({
      documents: 2,
      pages: 3,
      blocks: 7,
      tables: 0,
      tableCells: 0,
      chunks: 3,
    });
    expect(status.vectorStore).toEqual({ count: 3, matchesChunks: true, error: null });
    expect(status.configuration.language).toBe("en");
    expect(status.configuration.embedding).toEqual({
      model: "fake-embed-model",
      dimension: 16,
      normalize: true,
      maxInputChars: 12_000,
      queryPrefix: "",
      documentPrefix: "",
    });
    expect(status.configuration.lexical).toEqual({
      backend: "fts5_word_bm25",
      tokenizer: "porter unicode61",
    });
    expect(status.configuration.vectorStore).toEqual({
      name: "fake-vector",
      collection: "fake_chunks",
    });
    expect(status.counts).toMatchObject({ documents: 2, chunks: 3 });
    expect(status).not.toHaveProperty("manifest");
    expect(status.builtAt).not.toBeNull();

    const primary = await instance.search("harvested");
    expect(Object.keys(primary).sort()).toEqual([
      "context",
      "contractVersion",
      "hits",
      "indexVersion",
      "query",
    ]);
    expect(primary.contractVersion).toBe("5");
    expect(primary.query).toBe("harvested");
    expect(primary.indexVersion).toBe(report.indexVersion);
    expect(primary.hits.length).toBeGreaterThan(0);
    const top = primary.hits[0];
    if (top === undefined) throw new Error("expected top hit");
    expect(Object.keys(top).sort()).toEqual(["chunkType", "citation", "content", "rank", "scores"]);
    expect(Object.keys(top.citation).sort()).toEqual([
      "chunkId",
      "documentId",
      "id",
      "locator",
      "source",
      "title",
    ]);
    expect(Object.keys(top.citation.source).sort()).toEqual([
      "contentHash",
      "filename",
      "parserVersion",
      "uri",
      "version",
    ]);
    expect(Object.keys(top.citation.locator).sort()).toEqual(["blockIds", "pages", "sectionPath"]);
    expect(Object.keys(top.scores ?? {}).sort()).toEqual(["channels", "fused"]);
    expect(top).toMatchObject({
      content: "Alpha Overview\n\nAlpha apples are harvested in autumn.",
      chunkType: "text",
      rank: 1,
      citation: {
        id: makeChunkId(alphaDocId, 0),
        documentId: alphaDocId,
        chunkId: makeChunkId(alphaDocId, 0),
        title: "Alpha Document",
        source: {
          uri: alphaPath,
          filename: "alpha.pdf",
          contentHash: sha256Hex(alphaBytes),
          parserVersion: "fake-1",
          version: 1,
        },
        locator: {
          pages: [1],
          sectionPath: ["Alpha Overview"],
          blockIds: [makeBlockId(alphaDocId, 1, 0), makeBlockId(alphaDocId, 1, 1)],
        },
      },
    });
    expect(top.citation.locator).not.toHaveProperty("tableId");
    expect(top.citation.locator).not.toHaveProperty("rowIndex");
    expect(top.citation.locator).not.toHaveProperty("cellIds");
    expect(top.scores?.fused).toBeGreaterThan(0);
    expect(typeof top.scores?.channels?.dense).toBe("number");
    expect(top.scores?.channels?.lexical).toBeGreaterThan(0);
    expect(top.scores?.channels?.exact_lexical).toBeUndefined();
    expect(primary.context.length).toBeGreaterThan(0);
    expect(primary.context.length).toBeLessThanOrEqual(primary.hits.length);
    expect(primary.context[0]?.citation.chunkId).toBe(top.citation.chunkId);

    // JSON serialization works and the result contains no answer/tool fields.
    const serialized = JSON.stringify(primary);
    expect(typeof serialized).toBe("string");
    expect(JSON.parse(serialized)).toEqual(primary);
    expect(serialized).not.toContain("asTool");
    expect(primary).not.toHaveProperty("answer");
    expect(primary).not.toHaveProperty("tool");
    expect(primary).not.toHaveProperty("llm");
    expect(top).not.toHaveProperty("answer");

    // 1-based pages for a chunk on the second page.
    const pageTwo = await instance.search("cellars", { topK: 2 });
    expect(pageTwo.hits.length).toBeLessThanOrEqual(2);
    const secondPageHit = pageTwo.hits[0];
    if (secondPageHit === undefined) throw new Error("expected second page hit");
    expect(secondPageHit.citation.chunkId).toBe(makeChunkId(alphaDocId, 1));
    expect(secondPageHit.citation.locator.pages).toEqual([2]);
    expect(secondPageHit.content).toContain("cool cellars");
    expect(secondPageHit.content).toContain("RX-2048");
    expect(secondPageHit.content).not.toContain("Page footer");

    // Exact identifier query activates the exact lexical channel.
    const exact = await instance.search("RX-2048");
    const exactTop = exact.hits[0];
    if (exactTop === undefined) throw new Error("expected exact hit");
    expect(exactTop.citation.chunkId).toBe(makeChunkId(alphaDocId, 1));
    expect(exactTop.scores?.channels?.exact_lexical).toBeGreaterThan(0);

    // Filters apply across channels.
    const betaSearch = await instance.search("bananas");
    const betaTop = betaSearch.hits[0];
    if (betaTop === undefined) throw new Error("expected beta hit");
    expect(betaTop.citation.documentId).toBe(betaDocId);
    expect(betaTop.citation.title).toBe("Beta Document");
    expect(betaTop.citation.locator.pages).toEqual([1]);
    expect(betaTop.content).toContain("bananas");

    const docFiltered = await instance.search("cellars", {
      filters: { documentIds: [alphaDocId] },
    });
    expect(docFiltered.hits.length).toBeGreaterThan(0);
    expect(docFiltered.hits.every((hit) => hit.citation.documentId === alphaDocId)).toBe(true);

    const otherDocFiltered = await instance.search("cellars", {
      filters: { documentIds: [betaDocId] },
    });
    expect(otherDocFiltered.hits.length).toBeGreaterThan(0);
    expect(otherDocFiltered.hits.every((hit) => hit.citation.documentId === betaDocId)).toBe(true);

    const pageFiltered = await instance.search("cellars", { filters: { pages: [2] } });
    expect(pageFiltered.hits.length).toBeGreaterThan(0);
    expect(pageFiltered.hits.every((hit) => hit.citation.locator.pages.includes(2))).toBe(true);

    const textType = await instance.search("harvested", { filters: { chunkTypes: ["text"] } });
    expect(textType.hits.length).toBeGreaterThan(0);
    expect(textType.hits.every((hit) => hit.chunkType === "text")).toBe(true);
    const excludedType = await instance.search("harvested", {
      filters: { excludeChunkTypes: ["text"] },
    });
    expect(excludedType.hits).toEqual([]);
    expect(excludedType.context).toEqual([]);
    expect(excludedType.indexVersion).toBe(report.indexVersion);
    const tableType = await instance.search("harvested", {
      filters: { chunkTypes: ["table_row"] },
    });
    expect(tableType.hits).toEqual([]);

    // Repeat add of the same directory skips without parsing or embedding.
    const parseCallsBefore = parser.parseCalls.length;
    const requestsBefore = server.requests.length;
    const repeat = await submitAndWait(instance, docsDir);
    expect(repeat).toMatchObject({ total: 2, ingested: 0, skipped: 2, failed: 0 });
    expect(repeat.indexVersion).toBe(report.indexVersion);
    expect(repeat.items.map((item) => item.status)).toEqual(["skipped", "skipped"]);
    for (const item of repeat.items) {
      expect(item).toMatchObject({
        status: "skipped",
        reason: "already_ingested",
        cacheHit: true,
      });
    }
    expect(repeat.items.map((item) => item.documentId)).toEqual([alphaDocId, betaDocId]);
    expect(parser.parseCalls).toHaveLength(parseCallsBefore);
    expect(server.requests).toHaveLength(requestsBefore);
    expect((await instance.status()).counts.chunks).toBe(3);

    // Force replacement with fewer chunks deletes the stale vector point.
    alphaRevised = true;
    const oldAlphaChunkOne = makeChunkId(alphaDocId, 1);
    const replaced = await submitAndWait(instance, alphaPath, { force: true });
    expect(replaced).toMatchObject({ total: 1, ingested: 1, skipped: 0, failed: 0 });
    expect(replaced.items[0]).toMatchObject({
      status: "ingested",
      documentId: alphaDocId,
      chunkCount: 1,
      pageCount: 1,
      blockCount: 2,
    });
    expect(replaced.indexVersion).not.toBe(report.indexVersion);
    const deletedAfterReplace = vectorStore.calls.delete.at(-1) ?? [];
    expect(deletedAfterReplace.map((ref) => ref.chunkId).sort()).toEqual(
      [makeChunkId(alphaDocId, 0), oldAlphaChunkOne].sort(),
    );
    expect(
      deletedAfterReplace.every(
        (ref) => typeof ref.vectorHash === "string" && ref.vectorHash.length === 64,
      ),
    ).toBe(true);
    expect(vectorStore.points.size).toBe(2);
    expect(
      [...vectorStore.points.values()].some(
        (point) => point.documentId === alphaDocId && point.chunkId === oldAlphaChunkOne,
      ),
    ).toBe(false);

    const replacedStatus = await instance.status();
    expect(replacedStatus.state).toBe("ready");
    expect(replacedStatus.indexVersion).toBe(replaced.indexVersion);
    expect(replacedStatus.counts).toMatchObject({ documents: 2, pages: 2, blocks: 4, chunks: 2 });
    expect(replacedStatus.vectorStore).toEqual({ count: 2, matchesChunks: true, error: null });

    const revisedSearch = await instance.search("cellar");
    const revisedTop = revisedSearch.hits[0];
    if (revisedTop === undefined) throw new Error("expected revised hit");
    expect(revisedTop.citation.chunkId).toBe(makeChunkId(alphaDocId, 0));
    expect(revisedTop.citation.locator.pages).toEqual([1]);
    expect(revisedTop.content).toContain("new cellar");
    expect(revisedSearch.indexVersion).toBe(replaced.indexVersion);

    await instance.close();
    await instance.close();
    rag = null;
    expect(parser.closeCalls).toBe(1);
    expect(vectorStore.calls.close).toBe(1);
    try {
      await instance.search("cellar");
      throw new Error("expected closed error");
    } catch (error) {
      expect(error).toBeInstanceOf(AyakaRagError);
      expect((error as AyakaRagError).code).toBe("closed");
    }
  });
});
