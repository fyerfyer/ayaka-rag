import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { PROJECTION_VERSION } from "../../../src/config/index.js";
import type { ChunkType, EvidenceRelation } from "../../../src/contracts/retrieval.js";
import { IndexNotReadyError } from "../../../src/errors.js";
import type { EvidenceStore } from "../../../src/storage/evidence/index.js";
import type { Db } from "../../../src/storage/sqlite.js";
import {
  createStructuredRetrievalHarness,
  makeChunk,
  makeDocument,
} from "./structured-rerank-helpers.js";

const harness = createStructuredRetrievalHarness();
const { commitDoc, makePipeline } = harness;

let db: Db;
let store: EvidenceStore;

describe("structured retrieval, rerank, neighbor context, and tracing", () => {
  beforeEach(() => {
    const ctx = harness.setup();
    db = ctx.db;
    store = ctx.store;
  });

  afterEach(() => harness.cleanup());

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
    expect(ok.contractVersion).toBe("5");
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
      makePipeline().search("alpha", {
        onTrace: (event) => {
          events.push({ ...event });
        },
      }),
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
      contractVersion: "5",
      query: "alpha",
      indexVersion: store.getManifest()?.indexVersion,
      hits: [],
      context: [],
    });

    const events: Array<Record<string, unknown>> = [];
    await pipeline.search("alpha", {
      filters: { documentIds: ["missing"] },
      onTrace: (event) => {
        events.push({ ...event });
      },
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
