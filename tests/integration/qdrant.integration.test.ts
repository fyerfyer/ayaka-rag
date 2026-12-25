import { randomUUID } from "node:crypto";
import { QdrantClient } from "@qdrant/js-client-rest";
import { describe, expect, it } from "vitest";
import { QdrantVectorStore } from "../../src/indexing/vectorstores/qdrant.js";
import type { VectorRecord } from "../../src/indexing/vectorstores/types.js";

const enabled = process.env.AYAKA_INTEGRATION === "1";
const url = process.env.AYAKA_QDRANT_URL ?? "http://127.0.0.1:6333";

describe.skipIf(!enabled)("qdrant integration", () => {
  it("creates an ephemeral collection, upserts, filters, counts and deletes points", async () => {
    const collection = `ayaka_it_${randomUUID().replace(/-/g, "")}`;
    const store = new QdrantVectorStore({ url, collection, timeoutMs: 10_000 });
    const admin = new QdrantClient({ url, timeout: 10_000 });
    const records: VectorRecord[] = [
      {
        documentId: "doc-it-a",
        chunkId: "c-it-a",
        vectorHash: "hash-it-a",
        vector: [1, 0, 0, 0],
        payload: {
          documentId: "doc-it-a",
          chunkId: "c-it-a",
          vectorHash: "hash-it-a",
          chunkType: "text",
          pages: [1],
          chunkIndex: 0,
          sectionPath: ["Intro"],
          blockIds: ["b-a"],
          tableId: null,
          rowIndex: null,
          cellIds: [],
          headerPath: [],
          unit: "",
        },
      },
      {
        documentId: "doc-it-b",
        chunkId: "c-it-b",
        vectorHash: "hash-it-b",
        vector: [0, 1, 0, 0],
        payload: {
          documentId: "doc-it-b",
          chunkId: "c-it-b",
          vectorHash: "hash-it-b",
          chunkType: "text",
          pages: [2],
          chunkIndex: 0,
          sectionPath: ["Other"],
          blockIds: ["b-b"],
          tableId: null,
          rowIndex: null,
          cellIds: [],
          headerPath: [],
          unit: "",
        },
      },
    ];
    try {
      await store.ensureCollection({ name: collection, dimension: 4, distance: "cosine" });
      await store.upsert(records);
      expect(await store.count()).toBe(2);
      const hits = await store.search({ vector: [1, 0, 0, 0], topK: 2 });
      expect(hits[0]?.chunkId).toBe("c-it-a");
      const filtered = await store.search({
        vector: [1, 0, 0, 0],
        topK: 2,
        filters: { documentIds: ["doc-it-b"] },
      });
      expect(filtered.map((hit) => hit.chunkId)).toEqual(["c-it-b"]);
      const paged = await store.search({
        vector: [1, 0, 0, 0],
        topK: 2,
        filters: { pages: [2] },
      });
      expect(paged.map((hit) => hit.chunkId)).toEqual(["c-it-b"]);
      await store.delete([{ documentId: "doc-it-a", chunkId: "c-it-a", vectorHash: "hash-it-a" }]);
      expect(await store.count()).toBe(1);
    } finally {
      await admin.deleteCollection(collection).catch(() => undefined);
      await store.close();
    }
  });
});
