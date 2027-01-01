import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { FakeRerankServer } from "../../fakes/fake-rerank-server.js";
import type { FakeVectorStore } from "../../fakes/fake-vector-store.js";
import {
  createStructuredRetrievalHarness,
  makeChunk,
  makeDocument,
} from "./structured-rerank-helpers.js";

const harness = createStructuredRetrievalHarness();
const { commitDoc, makePipeline, makeRerankClient } = harness;

let vectorStore: FakeVectorStore;

describe("structured retrieval, rerank, neighbor context, and tracing", () => {
  beforeEach(() => {
    const ctx = harness.setup();
    vectorStore = ctx.vectorStore;
  });

  afterEach(() => harness.cleanup());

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
        onTrace: (event) => {
          events.push({ ...event });
        },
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
});
