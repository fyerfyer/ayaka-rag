import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { stableHashWithLength } from "../../../src/domain/ids.js";
import { computeCanonicalDigestState } from "../../../src/storage/digest-state.js";
import {
  addDigestContribution,
  computeDocumentDigestContribution,
  emptyDigestState,
  finalizeChunkHash,
  finalizeCorpusHash,
  finalizeDenseTextHash,
  subtractDigestContribution,
} from "../../../src/storage/digests.js";
import {
  commitDoc,
  createStorageIncrementalHarness,
  expectManifestMatchesCanonical,
  makeChunk,
  makeDoc,
  makeInput,
} from "./storage-incremental-helpers.js";

const harness = createStorageIncrementalHarness();
const { openStore } = harness;

describe("incremental storage maintenance", () => {
  beforeEach(() => {
    harness.setup();
  });

  afterEach(() => harness.cleanup());

  it("defines deterministic domain-separated per-document digest contributions with commutative sums", () => {
    const empty = emptyDigestState();
    expect(empty).toEqual({
      corpusSum: "0".repeat(64),
      chunkSum: "0".repeat(64),
      denseSum: "0".repeat(64),
      documentCount: 0,
      chunkCount: 0,
    });
    expect(finalizeCorpusHash(empty)).toMatch(/^[0-9a-f]{64}$/);
    expect(finalizeChunkHash(empty)).toMatch(/^[0-9a-f]{64}$/);
    expect(finalizeDenseTextHash(empty)).toMatch(/^[0-9a-f]{64}$/);
    expect(
      new Set([finalizeCorpusHash(empty), finalizeChunkHash(empty), finalizeDenseTextHash(empty)])
        .size,
    ).toBe(3);

    const docA = computeDocumentDigestContribution({
      document: { id: "doc-a", sourceHash: "hash-a" },
      chunks: [
        { id: "c-a-1", contentHash: "content-a-1", embeddingText: "embed-a-1" },
        { id: "c-a-0", contentHash: "content-a-0", embeddingText: "embed-a-0" },
      ],
    });
    const docAResorted = computeDocumentDigestContribution({
      document: { id: "doc-a", sourceHash: "hash-a" },
      chunks: [
        { id: "c-a-1", contentHash: "content-a-1", embeddingText: "embed-a-1" },
        { id: "c-a-0", contentHash: "content-a-0", embeddingText: "embed-a-0" },
      ],
    });
    expect(docAResorted).toEqual(docA);
    expect(docA.chunkCount).toBe(2);
    const reorderedSameId = computeDocumentDigestContribution({
      document: { id: "doc-a", sourceHash: "hash-a" },
      chunks: [
        { id: "c-a-0", contentHash: "content-a-0", embeddingText: "embed-a-0" },
        { id: "c-a-1", contentHash: "content-a-1", embeddingText: "embed-a-1" },
      ],
    });
    expect(reorderedSameId.corpusDigest).toBe(docA.corpusDigest);
    expect(reorderedSameId.chunkDigest).toBe(docA.chunkDigest);
    expect(reorderedSameId.denseDigest).not.toBe(docA.denseDigest);

    const docB = computeDocumentDigestContribution({
      document: { id: "doc-b", sourceHash: "hash-b" },
      chunks: [{ id: "c-b-0", contentHash: "content-b-0", embeddingText: "embed-b-0" }],
    });
    const docZero = computeDocumentDigestContribution({
      document: { id: "doc-zero", sourceHash: "hash-zero" },
      chunks: [],
    });
    expect(docZero.chunkDigest).toBe("0".repeat(64));
    expect(docZero.denseDigest).toBe("0".repeat(64));
    expect(docZero.chunkCount).toBe(0);

    const orderAB = addDigestContribution(addDigestContribution(empty, docA), docB);
    const orderBA = addDigestContribution(addDigestContribution(empty, docB), docA);
    expect(orderAB).toEqual(orderBA);
    expect(orderAB.documentCount).toBe(2);
    expect(orderAB.chunkCount).toBe(3);
    const withZero = addDigestContribution(orderAB, docZero);
    expect(withZero.corpusSum).not.toBe(orderAB.corpusSum);
    expect(withZero.chunkSum).toBe(orderAB.chunkSum);
    expect(withZero.denseSum).toBe(orderAB.denseSum);
    expect(finalizeChunkHash(withZero)).toBe(finalizeChunkHash(orderAB));
    expect(finalizeDenseTextHash(withZero)).toBe(finalizeDenseTextHash(orderAB));
    expect(finalizeCorpusHash(withZero)).not.toBe(finalizeCorpusHash(orderAB));

    expect(subtractDigestContribution(withZero, docZero)).toEqual(orderAB);
    expect(subtractDigestContribution(orderAB, docB)).toEqual(addDigestContribution(empty, docA));
    expect(() => subtractDigestContribution(empty, docA)).toThrow(RangeError);

    const changedContent = computeDocumentDigestContribution({
      document: { id: "doc-a", sourceHash: "hash-a" },
      chunks: [
        { id: "c-a-1", contentHash: "content-a-1-changed", embeddingText: "embed-a-1" },
        { id: "c-a-0", contentHash: "content-a-0", embeddingText: "embed-a-0" },
      ],
    });
    expect(changedContent.corpusDigest).not.toBe(docA.corpusDigest);
    expect(changedContent.chunkDigest).not.toBe(docA.chunkDigest);
    expect(changedContent.denseDigest).toBe(docA.denseDigest);

    const changedEmbedding = computeDocumentDigestContribution({
      document: { id: "doc-a", sourceHash: "hash-a" },
      chunks: [
        { id: "c-a-1", contentHash: "content-a-1", embeddingText: "embed-a-1-changed" },
        { id: "c-a-0", contentHash: "content-a-0", embeddingText: "embed-a-0" },
      ],
    });
    expect(changedEmbedding.corpusDigest).toBe(docA.corpusDigest);
    expect(changedEmbedding.chunkDigest).toBe(docA.chunkDigest);
    expect(changedEmbedding.denseDigest).not.toBe(docA.denseDigest);
  });

  it("updates digests and manifest incrementally and matches full canonical recomputation", () => {
    const { db, store } = openStore("incremental.sqlite");
    try {
      const doc1 = makeDoc("doc-one");
      const chunks1 = [
        makeChunk(doc1.id, 0, "alpha apples", { embeddingText: "embed alpha" }),
        makeChunk(doc1.id, 1, "beta bananas", { embeddingText: "embed beta" }),
      ];
      commitDoc(store, doc1, [...chunks1].reverse());
      expectManifestMatchesCanonical(db, store);

      const docZero = makeDoc("doc-zero");
      const beforeZero = store.getManifest();
      commitDoc(store, docZero, []);
      const withZero = store.getManifest();
      expect(withZero?.counts).toEqual({ documents: 2, chunks: 2 });
      expect(withZero?.chunkHash).toBe(beforeZero?.chunkHash);
      expect(withZero?.denseTextHash).toBe(beforeZero?.denseTextHash);
      expect(withZero?.corpusHash).not.toBe(beforeZero?.corpusHash);
      expectManifestMatchesCanonical(db, store);

      store.deleteDocuments([docZero.id]);
      const afterZeroDelete = store.getManifest();
      expect(afterZeroDelete).toMatchObject({
        corpusHash: beforeZero?.corpusHash,
        chunkHash: beforeZero?.chunkHash,
        denseTextHash: beforeZero?.denseTextHash,
        counts: { documents: 1, chunks: 2 },
        builtAt: expect.any(String),
      });
      expectManifestMatchesCanonical(db, store);

      const doc2 = makeDoc("doc-two");
      commitDoc(store, doc2, [
        makeChunk(doc2.id, 0, "gamma grapes", { embeddingText: "embed gamma" }),
      ]);
      expectManifestMatchesCanonical(db, store);

      const replacementChunks = [
        makeChunk(doc1.id, 0, "alpha changed", { embeddingText: "embed alpha changed" }),
        makeChunk(doc1.id, 1, "beta changed", { embeddingText: "embed beta changed" }),
      ];
      const replaceResult = store.commitDocument(
        makeInput(makeDoc(doc1.id, { title: "Doc One Updated" }), replacementChunks),
      );
      expect(replaceResult.replaced).toBe(true);
      expect(replaceResult.oldChunks.map((ref) => ref.chunkId)).toEqual(
        chunks1.map((chunk) => chunk.id),
      );
      expectManifestMatchesCanonical(db, store);
      const manifest = store.getManifest();
      if (manifest === null) throw new Error("expected manifest");
      const state = computeCanonicalDigestState(db);
      expect(manifest.indexVersion).toBe(
        stableHashWithLength(
          32,
          "embed-model",
          "qdrant",
          "ayaka_chunks",
          manifest.corpusHash,
          manifest.chunkHash,
          manifest.denseTextHash,
          "chunking-hash-v1",
          4,
          "fts5_word_bm25",
          "porter unicode61",
        ),
      );
      expect(finalizeCorpusHash(state)).toBe(manifest.corpusHash);

      const storedState = db
        .prepare(
          "SELECT corpus_sum, chunk_sum, dense_sum, document_count, chunk_count FROM projection_state WHERE id = 1",
        )
        .get();
      expect(storedState).toEqual({
        corpus_sum: state.corpusSum,
        chunk_sum: state.chunkSum,
        dense_sum: state.denseSum,
        document_count: state.documentCount,
        chunk_count: state.chunkCount,
      });
      const digestRows = db
        .prepare("SELECT document_id, chunk_count FROM document_digests ORDER BY document_id")
        .all();
      expect(digestRows).toEqual([
        { document_id: doc1.id, chunk_count: 2 },
        { document_id: doc2.id, chunk_count: 1 },
      ]);

      store.deleteDocuments([doc2.id]);
      expectManifestMatchesCanonical(db, store);
      expect(
        (
          db
            .prepare("SELECT COUNT(*) AS count FROM document_digests WHERE document_id = ?")
            .get(doc2.id) as { count: number }
        ).count,
      ).toBe(0);
      expect(store.getManifest()?.counts).toEqual({ documents: 1, chunks: 2 });
      expect(store.getChunksByIds([replacementChunks[0]?.id ?? ""])[0]?.text).toBe("alpha changed");

      const finalDelete = store.deleteDocuments([doc1.id]);
      expect(finalDelete.deleted.map((document) => document.id)).toEqual([doc1.id]);
      expect(store.getManifest()).toBeNull();
      expect(db.prepare("SELECT * FROM projection_state WHERE id = 1").get()).toEqual({
        id: 1,
        corpus_sum: "0".repeat(64),
        chunk_sum: "0".repeat(64),
        dense_sum: "0".repeat(64),
        document_count: 0,
        chunk_count: 0,
      });
    } finally {
      db.close();
    }
  });

  it("produces identical digests and indexVersion regardless of document commit order", () => {
    const docA = makeDoc("doc-order-a");
    const docB = makeDoc("doc-order-b");
    const chunksA = [
      makeChunk(docA.id, 0, "alpha one", { embeddingText: "embed-a-one" }),
      makeChunk(docA.id, 1, "alpha two", { embeddingText: "embed-a-two" }),
    ];
    const chunksB = [makeChunk(docB.id, 0, "beta one", { embeddingText: "embed-b-one" })];

    const first = openStore("order-ab.sqlite");
    const second = openStore("order-ba.sqlite");
    try {
      commitDoc(first.store, docA, chunksA);
      commitDoc(first.store, docB, chunksB);
      commitDoc(second.store, docB, chunksB);
      commitDoc(second.store, docA, [...chunksA].reverse());

      expect(second.store.corpusHash()).toBe(first.store.corpusHash());
      expect(second.store.chunkHash()).toBe(first.store.chunkHash());
      expect(second.store.denseTextHash()).toBe(first.store.denseTextHash());
      const firstManifest = first.store.getManifest();
      const secondManifest = second.store.getManifest();
      expect(secondManifest).not.toBeNull();
      expect(firstManifest).not.toBeNull();
      expect(secondManifest).toMatchObject({
        corpusHash: firstManifest?.corpusHash,
        chunkHash: firstManifest?.chunkHash,
        denseTextHash: firstManifest?.denseTextHash,
        indexVersion: firstManifest?.indexVersion,
        counts: firstManifest?.counts,
      });
      expect(
        second.db
          .prepare(
            "SELECT document_id, corpus_digest, chunk_digest, dense_digest, chunk_count FROM document_digests ORDER BY document_id",
          )
          .all(),
      ).toEqual(
        first.db
          .prepare(
            "SELECT document_id, corpus_digest, chunk_digest, dense_digest, chunk_count FROM document_digests ORDER BY document_id",
          )
          .all(),
      );
      expect(
        second.db
          .prepare(
            "SELECT corpus_sum, chunk_sum, dense_sum, document_count, chunk_count FROM projection_state WHERE id = 1",
          )
          .get(),
      ).toEqual(
        first.db
          .prepare(
            "SELECT corpus_sum, chunk_sum, dense_sum, document_count, chunk_count FROM projection_state WHERE id = 1",
          )
          .get(),
      );
      expectManifestMatchesCanonical(first.db, first.store);
      expectManifestMatchesCanonical(second.db, second.store);
    } finally {
      first.db.close();
      second.db.close();
    }
  });
});
