import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { PROJECTION_CONFIG } from "../../src/config/index.js";
import type { Chunk } from "../../src/domain/chunks.js";
import type { StoredDocument } from "../../src/domain/documents.js";
import { makeBlockId, makeChunkContentHash, makeChunkId, sha256Hex } from "../../src/domain/ids.js";
import { LexicalIndex, rebuildLexicalProjection } from "../../src/indexing/lexical.js";
import { type CommitDocumentInput, EvidenceStore } from "../../src/storage/evidence/index.js";
import { type Db, openDatabase } from "../../src/storage/sqlite.js";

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
    pageStart: 0,
    pageEnd: 0,
    sectionPath: ["Section"],
    blockIds: [makeBlockId(documentId, 0, 0)],
    chunkType: "text",
    contentHash: makeChunkContentHash(text),
    tableId: null,
    cellIds: [],
    rowIndex: null,
    headerPath: [],
    unit: "",
    metadata: { chunkIndex },
    ...overrides,
  };
}

function commitDoc(
  store: EvidenceStore,
  documentId: string,
  chunks: Chunk[],
  title = `Title ${documentId}`,
  overrides: Partial<StoredDocument> = {},
): void {
  const document: StoredDocument = {
    id: documentId,
    version: 1,
    sourcePath: `/tmp/${documentId}.pdf`,
    sourceHash: sha256Hex(`source-${documentId}`),
    filename: `${documentId}.pdf`,
    title,
    pageCount: 1,
    parserVersion: "mineru-2026",
    parserFingerprint: "fingerprint-1",
    normalizerVersion: "3",
    createdAt: "2026-12-24T00:00:00Z",
    metadata: {},
    userMetadata: {},
    ...overrides,
  };
  const input: CommitDocumentInput = {
    document,
    pages: [],
    blocks: [],
    tables: [],
    cells: [],
    chunks,
    chunking: { strategy: "section_max", maxChars: 1800, maxEmbeddingChars: 12000 },
    chunkingHash: "chunking-hash",
    embedding: { model: "embed-model", normalize: true, dimension: 4 },
    vectorStore: { name: "qdrant", collection: "ayaka_chunks" },
    projections: PROJECTION_CONFIG,
  };
  store.commitDocument(input);
}

function hitIds(hits: Array<{ chunkId: string }>): string[] {
  return hits.map((hit) => hit.chunkId);
}

describe("LexicalIndex", () => {
  let workDir: string;
  let db: Db;
  let store: EvidenceStore;

  beforeEach(() => {
    workDir = mkdtempSync(path.join(tmpdir(), "ayaka-rag-lexical-"));
    db = openDatabase(path.join(workDir, "store.sqlite"));
    store = new EvidenceStore(db);
  });

  afterEach(() => {
    if (db.open) db.close();
    rmSync(workDir, { recursive: true, force: true });
  });

  it("indexes filename/source context and matches CJK reference spacing variants", () => {
    const docId = "doc-meta0000000";
    const body = makeChunk(docId, 0, "This chunk body has no identifier.");
    commitDoc(store, docId, [body], "标准文档", {
      filename: "20260615-YDT1258.3-2009-室内光缆.pdf",
      sourcePath: "/knowledge/cable/20260615-YDT1258.3-2009-室内光缆.pdf",
    });
    const index = new LexicalIndex(db);
    expect(hitIds(index.search("YD/T 1258.3-2009", 10))).toEqual([body.id]);
    expect(hitIds(index.search("knowledge cable", 10))).toEqual([body.id]);
    expect(hitIds(index.search("室内光缆", 10))).toEqual([body.id]);

    const refDocId = "doc-figure00000";
    const figure4 = makeChunk(refDocId, 0, "图 4 通信用层绞填充式室外光缆结构示意图");
    const figure44 = makeChunk(refDocId, 1, "图 44 其他光缆结构示意图");
    commitDoc(store, refDocId, [figure4, figure44]);
    const figureIndex = new LexicalIndex(db);
    const hits = figureIndex.search("图4", 10);
    expect(hits[0]?.chunkId).toBe(figure4.id);
    expect(hitIds(figureIndex.searchPhrase("图4", 10))).toEqual([figure4.id]);
  });

  it("preserves word/sub-token matching for case and spacing variants", () => {
    const docId = "doc-case0000000";
    const chunk = makeChunk(docId, 0, "ISO 9001 standard and REPORT 2024 summary.");
    commitDoc(store, docId, [chunk]);
    const index = new LexicalIndex(db);
    expect(hitIds(index.search("iso 9001", 10))).toEqual([chunk.id]);
    expect(hitIds(index.search("9001", 10))).toEqual([chunk.id]);
    expect(hitIds(index.search("report 2024", 10))).toEqual([chunk.id]);
    expect(hitIds(index.search("2024", 10))).toEqual([chunk.id]);
  });

  it("matches CJK bigrams, single characters, and mixed script tokens", () => {
    const docId = "doc-cjk0000000";
    const c0 = makeChunk(docId, 0, "人工智能正在改变世界");
    const c1 = makeChunk(docId, 1, "机器学习和深度学习");
    const c2 = makeChunk(docId, 2, "猫");
    const c3 = makeChunk(docId, 3, "Python 编程 2024");
    const c4 = makeChunk(docId, 4, "数据库优化技巧");
    commitDoc(store, docId, [c0, c1, c2, c3, c4]);
    const index = new LexicalIndex(db);

    expect(hitIds(index.search("人工", 10))).toEqual([c0.id]);
    expect(hitIds(index.search("工智", 10))).toEqual([c0.id]);
    expect(hitIds(index.search("智能", 10))).toEqual([c0.id]);
    expect(hitIds(index.search("改变世界", 10))).toEqual([c0.id]);
    expect(hitIds(index.search("猫", 10))).toEqual([c2.id]);
    expect(hitIds(index.search("机器", 10))).toEqual([c1.id]);
    expect(hitIds(index.search("学习", 10))).toEqual([c1.id]);
    expect(hitIds(index.search("python", 10))).toEqual([c3.id]);
    expect(hitIds(index.search("PYTHON", 10))).toEqual([c3.id]);
    expect(hitIds(index.search("编程", 10))).toEqual([c3.id]);
    expect(hitIds(index.search("2024", 10))).toEqual([c3.id]);
    expect(hitIds(index.search("数据库", 10))).toEqual([c4.id]);
    expect(index.search("不存在", 10)).toEqual([]);
  });

  it("matches exact phrase tokens contiguously via searchPhrase", () => {
    const docId = "doc-phrase00";
    const exact = makeChunk(docId, 0, "See https://example.com/spec for details.");
    const separate = makeChunk(
      docId,
      1,
      "https appears elsewhere and example com spec are separate.",
    );
    const reordered = makeChunk(docId, 2, "https example spec com");
    commitDoc(store, docId, [exact, separate, reordered]);
    const index = new LexicalIndex(db);

    expect(hitIds(index.searchPhrase("https://example.com/spec", 10))).toEqual([exact.id]);
    expect(hitIds(index.searchPhrase("https example com spec", 10))).toEqual([exact.id]);
    expect(hitIds(index.searchPhrase("spec example https", 10))).toEqual([]);
    expect(index.searchPhrase("!!!", 10)).toEqual([]);
    expect(index.searchPhrase("https", 10).length).toBeGreaterThan(1);
    expect(index.searchPhrase("https", 10, { allowedIds: new Set([exact.id]) })).toEqual([
      expect.objectContaining({ chunkId: exact.id }),
    ]);

    const filtered = new LexicalIndex(db, { stopwords: new Set(["example"]) });
    expect(hitIds(filtered.searchPhrase("https://example.com/spec", 10))).toEqual([exact.id]);
  });

  it("applies porter stemming for English morphology", () => {
    const docId = "doc-porter00";
    const p0 = makeChunk(docId, 0, "The server is running quickly with multiple runners.");
    const p1 = makeChunk(docId, 1, "He runs every morning.");
    const p2 = makeChunk(docId, 2, "The devices are connected to the network.");
    commitDoc(store, docId, [p0, p1, p2]);
    const index = new LexicalIndex(db);

    expect(hitIds(index.search("runs", 10)).sort()).toEqual([p0.id, p1.id].sort());
    expect(hitIds(index.search("running", 10)).sort()).toEqual([p0.id, p1.id].sort());
    expect(hitIds(index.search("run", 10)).sort()).toEqual([p0.id, p1.id].sort());
    expect(hitIds(index.search("runner", 10))).toEqual([p0.id]);
    expect(hitIds(index.search("morning", 10))).toEqual([p1.id]);
    expect(hitIds(index.search("connections", 10))).toEqual([p2.id]);
  });

  it("filters stopwords only on the query side", () => {
    const docId = "doc-stop0000";
    const s0 = makeChunk(docId, 0, "the");
    const s1 = makeChunk(docId, 1, "the quick brown fox");
    const s2 = makeChunk(docId, 2, "plain text");
    commitDoc(store, docId, [s0, s1, s2]);

    const filtered = new LexicalIndex(db, { stopwords: new Set(["the", "quick"]) });
    const plain = new LexicalIndex(db);

    expect(filtered.search("the", 10)).toEqual([]);
    expect(filtered.search("the quick", 10)).toEqual([]);
    expect(hitIds(filtered.search("the fox", 10))).toEqual([s1.id]);
    expect(hitIds(filtered.search("quick brown", 10))).toEqual([s1.id]);
    expect(hitIds(filtered.search("plain quick", 10))).toEqual([s2.id]);
    expect(hitIds(plain.search("the", 10)).sort()).toEqual([s0.id, s1.id].sort());
  });

  it("indexes short tokens and digits", () => {
    const docId = "doc-short000";
    const chunk = makeChunk(docId, 0, "a b c ab x1 42 z");
    commitDoc(store, docId, [chunk]);
    const index = new LexicalIndex(db);

    for (const query of ["a", "b", "ab", "x1", "42", "z"]) {
      expect(hitIds(index.search(query, 10))).toEqual([chunk.id]);
    }
    expect(index.search("zz", 10)).toEqual([]);
  });

  it("orders matches by BM25 score descending", () => {
    const docId = "doc-bm250000";
    const b1 = makeChunk(docId, 0, "alpha beta gamma delta epsilon zeta eta theta");
    const b2 = makeChunk(docId, 1, "alpha alpha alpha");
    const b3 = makeChunk(docId, 2, "unrelated words only");
    commitDoc(store, docId, [b1, b2, b3]);
    const index = new LexicalIndex(db);

    const results = index.search("alpha", 10);
    expect(results.map((hit) => hit.chunkId)).toEqual([b2.id, b1.id]);
    const [first, second] = results;
    if (!first || !second) throw new Error("expected two lexical hits");
    expect(first.score).toBeGreaterThan(second.score);
    expect(second.score).toBeGreaterThan(0);
  });

  it("breaks BM25 ties by chunk id ascending", () => {
    const docId = "doc-tie00000";
    const t0 = makeChunk(docId, 0, "tiebreaker token");
    const t1 = makeChunk(docId, 1, "tiebreaker token");
    commitDoc(store, docId, [t1, t0]);
    const index = new LexicalIndex(db);

    const results = index.search("tiebreaker", 10);
    expect(results.map((hit) => hit.chunkId)).toEqual([t0.id, t1.id]);
    const [first, second] = results;
    if (!first || !second) throw new Error("expected two lexical hits");
    expect(first.score).toBeCloseTo(second.score, 10);
  });

  it("applies allowedIds and chunkType before the SQL LIMIT and slices offset/topK", () => {
    const docId = "doc-many0000";
    const filler =
      "lorem ipsum dolor sit amet consectetur adipiscing elit sed do eiusmod tempor incididunt ut labore";
    const chunks: Chunk[] = [];
    for (let index = 0; index < 259; index += 1) {
      chunks.push(makeChunk(docId, index, "needle"));
    }
    const target = makeChunk(docId, 259, `needle ${filler}`, {
      chunkType: "table_row" as unknown as Chunk["chunkType"],
    });
    chunks.push(target);
    commitDoc(store, docId, chunks);
    const index = new LexicalIndex(db);
    const firstId = chunks[0]?.id ?? "";
    const secondId = chunks[1]?.id ?? "";
    const fifthId = chunks[4]?.id ?? "";
    const eighthId = chunks[7]?.id ?? "";

    expect(hitIds(index.search("needle", 10, { allowedIds: new Set([target.id]) }))).toEqual([
      target.id,
    ]);
    expect(
      hitIds(index.search("needle", 10, { allowedIds: new Set([target.id, firstId]) })),
    ).toEqual([firstId, target.id]);
    expect(index.search("needle", 10, { allowedIds: new Set() })).toEqual([]);
    const unfiltered = index.search("needle", 10, { allowedIds: null });
    expect(unfiltered).toHaveLength(10);
    expect(unfiltered.map((hit) => hit.chunkId)).not.toContain(target.id);

    expect(hitIds(index.search("needle", 10, { chunkType: "table_row" }))).toEqual([target.id]);
    const textHits = index.search("needle", 10, { chunkType: "text" });
    expect(textHits).toHaveLength(10);
    expect(textHits.map((hit) => hit.chunkId)).not.toContain(target.id);
    expect(index.search("needle", 10, { chunkType: "image" })).toEqual([]);

    const fullText = index.search("needle", 50, { chunkType: "text" });
    expect(fullText.map((hit) => hit.chunkId)).toEqual(
      chunks.slice(0, 50).map((chunk) => chunk.id),
    );
    expect(hitIds(index.search("needle", 5, { chunkType: "text", offset: 10 }))).toEqual(
      fullText.slice(10, 15).map((hit) => hit.chunkId),
    );
    expect(index.search("needle", 5, { offset: 500 })).toEqual([]);

    const subset = new Set([eighthId, secondId, fifthId]);
    expect(hitIds(index.search("needle", 10, { allowedIds: subset }))).toEqual([
      secondId,
      fifthId,
      eighthId,
    ]);
    expect(hitIds(index.search("needle", 2, { allowedIds: subset, offset: 1 }))).toEqual([
      fifthId,
      eighthId,
    ]);

    expect(index.search("needle", 0)).toEqual([]);
    expect(index.search("needle", -5)).toEqual([]);
    expect(index.search("needle", 10, { offset: -1 })).toEqual([]);
  });

  it("pushes documentIds, pages, chunkTypes, and excludeChunkTypes filters into lexical SQL", () => {
    const docA = "doc-filter-a00";
    const docB = "doc-filter-b00";
    const a0 = makeChunk(docA, 0, "needle alpha", { pageStart: 1, pageEnd: 1 });
    const a1 = makeChunk(docA, 1, "needle table row", {
      pageStart: 2,
      pageEnd: 3,
      chunkType: "table_row" as unknown as Chunk["chunkType"],
    });
    const b0 = makeChunk(docB, 0, "needle image caption", {
      pageStart: 1,
      pageEnd: 2,
      chunkType: "image" as unknown as Chunk["chunkType"],
    });
    const b1 = makeChunk(docB, 1, "needle see https://example.com/spec details", {
      pageStart: 3,
      pageEnd: 3,
    });
    commitDoc(store, docA, [a0, a1]);
    commitDoc(store, docB, [b0, b1]);
    const index = new LexicalIndex(db);
    const allIds = [a0.id, a1.id, b0.id, b1.id].sort();

    expect(hitIds(index.search("needle", 10, { filters: {} })).sort()).toEqual(allIds);
    expect(hitIds(index.search("needle", 10, { filters: { documentIds: [docA] } })).sort()).toEqual(
      [a0.id, a1.id].sort(),
    );
    expect(hitIds(index.search("needle", 10, { filters: { pages: [2] } })).sort()).toEqual(
      [a1.id, b0.id].sort(),
    );
    expect(
      hitIds(index.search("needle", 10, { filters: { chunkTypes: ["table_row"] } })).sort(),
    ).toEqual([a1.id]);
    expect(
      hitIds(
        index.search("needle", 10, {
          filters: { excludeChunkTypes: ["text", "table_row"] },
        }),
      ).sort(),
    ).toEqual([b0.id]);
    expect(
      hitIds(
        index.search("needle", 10, {
          filters: { documentIds: [docA], pages: [2], chunkTypes: ["table_row"] },
        }),
      ),
    ).toEqual([a1.id]);
    expect(index.search("needle", 10, { filters: { documentIds: [] } })).toEqual([]);
    expect(index.search("needle", 10, { filters: { pages: [] } })).toEqual([]);
    expect(index.search("needle", 10, { filters: { chunkTypes: [] } })).toEqual([]);
    expect(
      hitIds(index.search("needle", 10, { filters: { excludeChunkTypes: [] } })).sort(),
    ).toEqual(allIds);

    expect(
      hitIds(
        index.searchPhrase("https://example.com/spec", 10, {
          filters: { documentIds: [docB] },
        }),
      ),
    ).toEqual([b1.id]);
    expect(
      index.searchPhrase("https://example.com/spec", 10, {
        filters: { documentIds: [docA] },
      }),
    ).toEqual([]);
  });

  it("returns empty results for empty or punctuation-only queries and safely handles FTS syntax", () => {
    const docId = "doc-special0";
    const chunk = makeChunk(docId, 0, "needle alpha beta");
    commitDoc(store, docId, [chunk]);
    const index = new LexicalIndex(db);

    for (const query of ["", "   ", "\t\n", "!!! ??? ... ---", "*", '"', '""', "()"]) {
      expect(index.search(query, 10)).toEqual([]);
    }

    const specialQueries = [
      '"needle"',
      "NEAR(alpha beta)",
      "alpha OR beta",
      "alpha)*",
      "foo:bar",
      "^alpha",
      "alpha - beta",
      'needle" OR 1=1 --',
      "alpha AND",
      "NOT beta",
    ];
    for (const query of specialQueries) {
      expect(() => index.search(query, 10)).not.toThrow();
    }
    expect(hitIds(index.search('"needle"', 10))).toEqual([chunk.id]);
    expect(hitIds(index.search("NEAR(alpha beta)", 10))).toEqual([chunk.id]);
    expect(hitIds(index.search("alpha)*", 10))).toEqual([chunk.id]);
    expect(index.search("foo:bar", 10)).toEqual([]);
  });

  it("detects stale projections, rebuilds in place, and stays idempotent", () => {
    const docId = "doc-proj0000";
    const index = new LexicalIndex(db);

    expect(index.projectionIssue()).not.toBeNull();
    expect(index.ensureProjection()).toBe(0);
    expect(index.projectionIssue()).toBeNull();
    expect(index.ensureProjection()).toBe(0);

    const chunk0 = makeChunk(docId, 0, "oldtoken alpha");
    const chunk1 = makeChunk(docId, 1, "second oldtoken");
    commitDoc(store, docId, [chunk0, chunk1]);
    expect(index.projectionIssue()).toBeNull();
    expect(hitIds(index.search("oldtoken", 10)).sort()).toEqual([chunk0.id, chunk1.id].sort());

    const newChunk = makeChunk(docId, 0, "newtoken gamma");
    store.replaceChunks(docId, [newChunk]);
    expect(index.projectionIssue()).not.toBeNull();
    expect(index.search("newtoken", 10)).toEqual([]);
    expect(index.ensureProjection()).toBe(1);
    expect(index.projectionIssue()).toBeNull();
    expect(hitIds(index.search("newtoken", 10))).toEqual([newChunk.id]);
    expect(index.search("oldtoken", 10)).toEqual([]);

    db.prepare(
      `INSERT INTO chunks_fts_word (chunk_id, document_id, text, section_path, doc_title)
       VALUES (?, ?, ?, ?, ?)`,
    ).run("bogus-chunk", docId, "bogus", "section", "title");
    expect(index.projectionIssue()).toMatch(/rows/);
    expect(index.rebuild()).toBe(1);
    expect(index.projectionIssue()).toBeNull();

    const corruptions = [
      "UPDATE lexical_projection_meta SET backend = 'fts5_trigram' WHERE table_name = 'chunks_fts_word'",
      "UPDATE lexical_projection_meta SET tokenizer = 'unicode61' WHERE table_name = 'chunks_fts_word'",
      "UPDATE lexical_projection_meta SET k1 = 2.0 WHERE table_name = 'chunks_fts_word'",
      "UPDATE lexical_projection_meta SET b = 0.5 WHERE table_name = 'chunks_fts_word'",
      "UPDATE lexical_projection_meta SET row_count = 99 WHERE table_name = 'chunks_fts_word'",
      `DELETE FROM lexical_projection_rowids WHERE chunk_id = '${newChunk.id}'`,
      "DELETE FROM lexical_projection_meta WHERE table_name = 'chunks_fts_word'",
      "DELETE FROM chunks_fts_word",
    ];
    for (const sql of corruptions) {
      db.exec(sql);
      expect(index.projectionIssue()).not.toBeNull();
      expect(index.ensureProjection()).toBe(1);
      expect(index.projectionIssue()).toBeNull();
    }

    expect(index.ensureProjection({ rebuild: true })).toBe(1);
    expect(index.projectionIssue()).toBeNull();

    const firstCount = index.rebuild();
    const firstRows = db
      .prepare(
        "SELECT chunk_id, text, section_path, doc_title FROM chunks_fts_word ORDER BY chunk_id",
      )
      .all();
    const firstMeta = db
      .prepare(
        "SELECT backend, tokenizer, k1, b, chunk_hash FROM lexical_projection_meta WHERE table_name = 'chunks_fts_word'",
      )
      .get() as { chunk_hash: string };
    const secondCount = index.rebuild();
    const secondRows = db
      .prepare(
        "SELECT chunk_id, text, section_path, doc_title FROM chunks_fts_word ORDER BY chunk_id",
      )
      .all();
    const secondMeta = db
      .prepare(
        "SELECT backend, tokenizer, k1, b, chunk_hash FROM lexical_projection_meta WHERE table_name = 'chunks_fts_word'",
      )
      .get() as { chunk_hash: string };
    expect(firstCount).toBe(1);
    expect(secondCount).toBe(1);
    expect(secondRows).toEqual(firstRows);
    expect(secondMeta).toEqual(firstMeta);
    expect(secondMeta.chunk_hash).toBe(store.chunkHash());
    expect(hitIds(index.search("newtoken", 10))).toEqual([newChunk.id]);

    db.prepare(
      "UPDATE lexical_projection_meta SET backend = 'broken' WHERE table_name = 'chunks_fts_word'",
    ).run();
    expect(index.projectionIssue()).not.toBeNull();
    expect(rebuildLexicalProjection(db)).toBe(1);
    expect(index.projectionIssue()).toBeNull();

    const replacedChunk = makeChunk(docId, 0, "fresh token");
    commitDoc(store, docId, [replacedChunk]);
    expect(index.projectionIssue()).toBeNull();
    expect(hitIds(index.search("fresh", 10))).toEqual([replacedChunk.id]);
    expect(index.search("newtoken", 10)).toEqual([]);
  });
});
