import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Chunk } from "../../../src/domain/chunks.js";
import { InvalidArgumentError } from "../../../src/errors.js";
import { EvidenceStore } from "../../../src/storage/evidence/index.js";
import { openDatabase } from "../../../src/storage/sqlite.js";
import { commitDoc, createSqliteStoreHarness, makeChunk, makeDoc } from "./sqlite-store-helpers.js";

const harness = createSqliteStoreHarness();

let workDir: string;
let store: EvidenceStore;

describe("openDatabase", () => {
  beforeEach(() => {
    const ctx = harness.setup();
    workDir = ctx.workDir;
    store = ctx.store;
  });

  afterEach(() => harness.cleanup());

  it("checks whether chunks match filters without materializing matching chunk ids", () => {
    const doc1 = makeDoc("doc-filter-1", {
      userMetadata: { tenant: "t1", public: true, level: 1 },
    });
    const doc2 = makeDoc("doc-filter-2", {
      userMetadata: { tenant: "t2", public: false, level: 2 },
    });
    const doc3 = makeDoc("doc-filter-3", {
      userMetadata: { tenant: "t1", public: false, level: 3 },
    });
    const c1 = makeChunk(doc1.id, 0, "c1", { pageStart: 0, pageEnd: 1 });
    const c2 = makeChunk(doc1.id, 1, "c2", {
      pageStart: 2,
      pageEnd: 4,
      chunkType: "table_row" as unknown as Chunk["chunkType"],
    });
    const c3 = makeChunk(doc2.id, 0, "c3", { pageStart: 0, pageEnd: 0 });
    const c4 = makeChunk(doc2.id, 1, "c4", {
      pageStart: 3,
      pageEnd: 5,
      chunkType: "image" as unknown as Chunk["chunkType"],
    });
    const c5 = makeChunk(doc3.id, 0, "c5", {
      pageStart: 1,
      pageEnd: 2,
      chunkType: "table_row" as unknown as Chunk["chunkType"],
    });
    const boolDoc = makeDoc("doc-filter-bool", {
      userMetadata: { tenant: "t4", flag: true, zero: false, one: 1 },
    });
    const numberDoc = makeDoc("doc-filter-number", {
      userMetadata: { tenant: "t5", flag: 1, zero: 0, one: true },
    });
    commitDoc(store, doc1, [c1, c2]);
    commitDoc(store, doc2, [c3, c4]);
    commitDoc(store, doc3, [c5]);
    commitDoc(store, boolDoc, [makeChunk(boolDoc.id, 0, "bool doc")]);
    commitDoc(store, numberDoc, [makeChunk(numberDoc.id, 0, "number doc")]);

    const has = (filters: Parameters<EvidenceStore["hasChunksMatchingFilters"]>[0]): boolean =>
      store.hasChunksMatchingFilters(filters);

    expect(has({})).toBe(true);
    expect(has({ documentIds: [doc1.id] })).toBe(true);
    expect(has({ documentIds: [doc1.id, doc3.id] })).toBe(true);
    expect(has({ documentIds: [doc1.id, doc2.id], pages: [4] })).toBe(true);
    expect(has({ documentIds: [] })).toBe(false);
    expect(has({ documentIds: ["doc-missing"] })).toBe(false);
    expect(has({ pages: [0] })).toBe(true);
    expect(has({ pages: [4] })).toBe(true);
    expect(has({ pages: [6] })).toBe(false);
    expect(has({ pages: [] })).toBe(false);
    expect(has({ chunkTypes: ["table_row"] })).toBe(true);
    expect(has({ chunkTypes: ["image"] })).toBe(true);
    expect(has({ chunkTypes: ["table_row"], documentIds: [doc2.id] })).toBe(false);
    expect(has({ chunkTypes: [] })).toBe(false);
    expect(has({ excludeChunkTypes: ["table_row"] })).toBe(true);
    expect(has({ excludeChunkTypes: ["image", "table_row", "text"] })).toBe(false);
    expect(has({ excludeChunkTypes: [] })).toBe(true);
    expect(has({ documentIds: [doc1.id], pages: [4], chunkTypes: ["table_row"] })).toBe(true);
    expect(has({ documentIds: [doc1.id], excludeChunkTypes: ["table_row"] })).toBe(true);
    expect(has({ documentIds: [doc1.id], pages: [4], chunkTypes: ["image"] })).toBe(false);

    expect(has({ metadata: { tenant: "t1" } })).toBe(true);
    expect(has({ metadata: { tenant: "t1", public: true } })).toBe(true);
    expect(has({ metadata: { tenant: "t1", public: false, level: 3 } })).toBe(true);
    expect(has({ metadata: { tenant: "t3" } })).toBe(false);
    expect(has({ metadata: { tenant: "t1", level: 2 } })).toBe(false);
    expect(has({ metadata: { public: "true" } })).toBe(false);
    expect(has({ documentIds: [doc2.id], metadata: { tenant: "t1" } })).toBe(false);
    expect(has({ pages: [4], metadata: { tenant: "t2" } })).toBe(true);
    expect(() => has({ metadata: {} })).toThrow(InvalidArgumentError);

    expect(has({ metadata: { flag: true } })).toBe(true);
    expect(has({ metadata: { flag: 1 } })).toBe(true);
    expect(store.getDocumentIdsByMetadata({ flag: true })).toEqual([boolDoc.id]);
    expect(store.getDocumentIdsByMetadata({ flag: 1 })).toEqual([numberDoc.id]);
    expect(store.getDocumentIdsByMetadata({ zero: false })).toEqual([boolDoc.id]);
    expect(store.getDocumentIdsByMetadata({ zero: 0 })).toEqual([numberDoc.id]);
    expect(store.getDocumentIdsByMetadata({ one: 1 })).toEqual([boolDoc.id]);
    expect(store.getDocumentIdsByMetadata({ one: true })).toEqual([numberDoc.id]);
    expect(store.getDocumentIdsByMetadata({ flag: "1" })).toEqual([]);
    expect(store.getDocumentIdsByMetadata({ tenant: "t1" })).toEqual([doc1.id, doc3.id].sort());
    expect(store.getDocumentIdsByMetadata({ tenant: "t1", public: false })).toEqual([doc3.id]);
    expect(store.getDocumentIdsByMetadata({ public: true })).toEqual([doc1.id]);
    expect(store.getDocumentIdsByMetadata({ level: 2 })).toEqual([doc2.id]);
    expect(store.getDocumentIdsByMetadata({ tenant: "missing" })).toEqual([]);
    expect(() => store.getDocumentIdsByMetadata({})).toThrow(InvalidArgumentError);
    expect(() =>
      store.getDocumentIdsByMetadata({ nested: { a: 1 } } as unknown as Parameters<
        EvidenceStore["getDocumentIdsByMetadata"]
      >[0]),
    ).toThrow(InvalidArgumentError);
  });

  it("computes deterministic corpus, chunk, and dense text hashes", () => {
    expect(store.corpusHash()).toMatch(/^[0-9a-f]{64}$/);
    expect(store.chunkHash()).toMatch(/^[0-9a-f]{64}$/);
    expect(store.denseTextHash()).toMatch(/^[0-9a-f]{64}$/);
    expect(store.corpusHash()).toBe(store.corpusHash());
    expect(store.chunkHash()).toBe(store.chunkHash());
    expect(store.denseTextHash()).toBe(store.denseTextHash());

    const doc1 = makeDoc("doc-hash-1");
    const doc2 = makeDoc("doc-hash-2");
    const d1c0 = makeChunk(doc1.id, 0, "alpha text", { embeddingText: "embed alpha" });
    const d1c1 = makeChunk(doc1.id, 1, "beta text", { embeddingText: "embed beta" });
    const d2c0 = makeChunk(doc2.id, 0, "gamma text", { embeddingText: "embed gamma" });

    const dbA = openDatabase(path.join(workDir, "hash-a.sqlite"));
    const storeA = new EvidenceStore(dbA);
    commitDoc(storeA, doc1, [d1c0, d1c1]);
    commitDoc(storeA, doc2, [d2c0]);

    const dbB = openDatabase(path.join(workDir, "hash-b.sqlite"));
    const storeB = new EvidenceStore(dbB);
    commitDoc(storeB, doc2, [d2c0]);
    commitDoc(storeB, doc1, [d1c1, d1c0]);

    expect(storeB.corpusHash()).toBe(storeA.corpusHash());
    expect(storeB.chunkHash()).toBe(storeA.chunkHash());
    expect(storeB.denseTextHash()).toBe(storeA.denseTextHash());
    expect(storeB.getManifest()?.indexVersion).toBe(storeA.getManifest()?.indexVersion);

    const dbC = openDatabase(path.join(workDir, "hash-c.sqlite"));
    const storeC = new EvidenceStore(dbC);
    commitDoc(storeC, doc1, [
      makeChunk(doc1.id, 0, "alpha text", { embeddingText: "different embed alpha" }),
      makeChunk(doc1.id, 1, "beta text", { embeddingText: "different embed beta" }),
    ]);
    commitDoc(storeC, doc2, [
      makeChunk(doc2.id, 0, "gamma text", { embeddingText: "different embed gamma" }),
    ]);
    expect(storeC.corpusHash()).toBe(storeA.corpusHash());
    expect(storeC.chunkHash()).toBe(storeA.chunkHash());
    expect(storeC.denseTextHash()).not.toBe(storeA.denseTextHash());
    expect(storeC.getManifest()?.indexVersion).not.toBe(storeA.getManifest()?.indexVersion);

    const dbD = openDatabase(path.join(workDir, "hash-d.sqlite"));
    const storeD = new EvidenceStore(dbD);
    commitDoc(storeD, doc1, [
      makeChunk(doc1.id, 0, "alpha changed", { embeddingText: "embed alpha" }),
      d1c1,
    ]);
    commitDoc(storeD, doc2, [d2c0]);
    expect(storeD.corpusHash()).not.toBe(storeA.corpusHash());
    expect(storeD.chunkHash()).not.toBe(storeA.chunkHash());
    expect(storeD.denseTextHash()).toBe(storeA.denseTextHash());
    expect(storeD.getManifest()?.indexVersion).not.toBe(storeA.getManifest()?.indexVersion);

    dbA.close();
    dbB.close();
    dbC.close();
    dbD.close();
  });
});
