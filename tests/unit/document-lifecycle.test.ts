import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Rag } from "../../src/client.js";
import type { RagConfig, RagDependencies } from "../../src/config/index.js";
import {
  AyakaRagError,
  IndexNotReadyError,
  IngestLockedError,
  InvalidArgumentError,
  VectorStoreError,
} from "../../src/errors.js";
import type { ParseResult, ParserSource } from "../../src/ingestion/parsers/types.js";
import {
  type Block,
  type Chunk,
  type Document,
  type ImageAsset,
  makeBlockId,
  makeChunkContentHash,
  makeChunkId,
  makeDocumentId,
  makeFigureId,
  makeTableCellId,
  makeTableId,
  NORMALIZER_VERSION,
  sha256Hex,
  type Table,
  type TableCell,
} from "../../src/models.js";
import { EvidenceStore } from "../../src/storage/evidence-store.js";
import { openDatabase } from "../../src/storage/sqlite.js";
import { IngestWriteLock } from "../../src/storage/write-lock.js";
import { FakeEmbeddingServer } from "../fakes/fake-embedding-server.js";
import { FakeParser } from "../fakes/fake-parser.js";
import { FakeVectorStore } from "../fakes/fake-vector-store.js";

function textResult(source: ParserSource, text: string): ParseResult {
  return {
    title: "Lifecycle Document",
    pages: [{ documentId: source.documentId, pageIndex: 1, width: null, height: null }],
    blocks: [
      {
        id: makeBlockId(source.documentId, 1, 0),
        documentId: source.documentId,
        pageIndex: 1,
        orderIndex: 0,
        type: "text",
        text,
        sectionPath: ["Body"],
        bbox: null,
        level: null,
        metadata: {},
      },
    ],
    tables: [],
    cells: [],
    imageAssets: [],
    parserVersion: "fake-parser-1",
    parserFingerprint: "fake-parser-fingerprint",
    normalizerVersion: NORMALIZER_VERSION,
  };
}

function mediaResult(source: ParserSource): ParseResult {
  const tableId = makeTableId(source.documentId, 1, 0);
  const tableBlockId = makeBlockId(source.documentId, 1, 1);
  const imageBlockId = makeBlockId(source.documentId, 1, 2);
  const blocks: Block[] = [
    {
      id: makeBlockId(source.documentId, 1, 0),
      documentId: source.documentId,
      pageIndex: 1,
      orderIndex: 0,
      type: "text",
      text: "alpha body content",
      sectionPath: ["Main"],
      bbox: null,
      level: null,
      metadata: {},
    },
    {
      id: tableBlockId,
      documentId: source.documentId,
      pageIndex: 1,
      orderIndex: 1,
      type: "table",
      text: "Metric | Values\nRevenue | 100",
      sectionPath: ["Main"],
      bbox: null,
      level: null,
      metadata: {},
    },
    {
      id: imageBlockId,
      documentId: source.documentId,
      pageIndex: 1,
      orderIndex: 2,
      type: "image",
      text: "alpha figure caption",
      sectionPath: ["Main"],
      bbox: null,
      level: null,
      metadata: { figureId: makeFigureId(source.documentId, 1, 2) },
    },
  ];
  const table: Table = {
    id: tableId,
    blockId: tableBlockId,
    documentId: source.documentId,
    pageIndex: 1,
    bbox: null,
    caption: "Summary",
    footnotes: ["note"],
    nRows: 2,
    nCols: 2,
    headerRows: 1,
    headerCols: 1,
    html: "<table></table>",
    markdown: "| Metric | Values |\n|---|---|\n| Revenue | 100 |",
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
      text: "100",
      isHeader: false,
      rowHeaderPath: ["Revenue"],
      colHeaderPath: ["Values"],
      normalizedText: "100",
      numberValue: 100,
      unit: "",
      scale: 1,
    },
  ];
  const imageAssets: ImageAsset[] = [
    {
      blockId: imageBlockId,
      name: "figure.png",
      mimeType: "image/png",
      data: new Uint8Array([9, 8, 7]),
    },
  ];
  return {
    title: "Media Document",
    pages: [{ documentId: source.documentId, pageIndex: 1, width: null, height: null }],
    blocks,
    tables: [table],
    cells,
    imageAssets,
    parserVersion: "fake-parser-1",
    parserFingerprint: "fake-parser-fingerprint",
    normalizerVersion: NORMALIZER_VERSION,
  };
}

function sqliteCounts(dataDir: string): {
  documents: number;
  chunks: number;
  fts: number;
  manifest: number;
} {
  const db = new Database(path.join(dataDir, "ayaka.sqlite3"));
  try {
    const row = db
      .prepare(
        `SELECT
           (SELECT COUNT(*) FROM documents) AS documents,
           (SELECT COUNT(*) FROM chunks) AS chunks,
           (SELECT COUNT(*) FROM chunks_fts_word) AS fts,
           (SELECT COUNT(*) FROM index_manifest) AS manifest`,
      )
      .get() as { documents: number; chunks: number; fts: number; manifest: number };
    return row;
  } finally {
    db.close();
  }
}

async function expectError(
  promise: Promise<unknown>,
  errorClass: new (...args: never[]) => Error,
  code?: string,
): Promise<Error> {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(errorClass);
    if (code !== undefined) {
      expect((error as { code?: string }).code).toBe(code);
    }
    return error as Error;
  }
  throw new Error(`Expected rejection with ${errorClass.name}`);
}

async function commitLegacyDuplicate(
  dataDir: string,
  sourcePath: string,
  text: string,
): Promise<Document> {
  const db = openDatabase(path.join(dataDir, "ayaka.sqlite3"));
  try {
    const store = new EvidenceStore(db);
    const manifest = store.getManifest();
    if (manifest === null || manifest.projections === undefined) {
      throw new Error("expected existing manifest before adding legacy duplicate");
    }
    const sourceHash = sha256Hex(`legacy-${text}`);
    const documentId = makeDocumentId(sourceHash);
    const document: Document = {
      id: documentId,
      version: 1,
      sourcePath,
      sourceHash,
      filename: path.basename(sourcePath),
      title: "Legacy Duplicate",
      pageCount: 1,
      parserVersion: "legacy-parser",
      parserFingerprint: "legacy-fingerprint",
      normalizerVersion: NORMALIZER_VERSION,
      createdAt: new Date().toISOString(),
      metadata: {},
      userMetadata: {},
    };
    const chunk: Chunk = {
      id: makeChunkId(documentId, 0),
      documentId,
      chunkIndex: 0,
      text,
      embeddingText: text,
      pageStart: 1,
      pageEnd: 1,
      sectionPath: ["Legacy"],
      blockIds: [makeBlockId(documentId, 1, 0)],
      chunkType: "text",
      contentHash: makeChunkContentHash(text),
      tableId: null,
      cellIds: [],
      rowIndex: null,
      headerPath: [],
      unit: "",
      metadata: {},
    };
    store.commitDocument({
      document,
      pages: [],
      blocks: [],
      tables: [],
      cells: [],
      chunks: [chunk],
      chunking: manifest.chunking,
      chunkingHash: manifest.chunkingHash,
      embedding: manifest.embedding,
      vectorStore: manifest.vectorStore,
      projections: manifest.projections,
    });
    return document;
  } finally {
    db.close();
  }
}

describe("document lifecycle and resolution APIs", () => {
  let tempDir: string;
  let dataDir: string;
  let server: FakeEmbeddingServer;
  let serverUrl: string;
  let parser: FakeParser;
  let vectorStore: FakeVectorStore;
  let currentRag: Rag | null = null;

  function baseConfig(overrides: Partial<RagConfig> = {}): RagConfig {
    return {
      dataDir,
      embedding: { endpoint: `${serverUrl}/v1/embeddings`, model: "fake-model" },
      ...overrides,
    };
  }

  async function openRag(
    options: { config?: Partial<RagConfig>; deps?: RagDependencies } = {},
  ): Promise<Rag> {
    const instance = await Rag.open(
      baseConfig(options.config),
      options.deps ?? { parser, vectorStore },
    );
    currentRag = instance;
    return instance;
  }

  function writeDoc(name: string, content: string): string {
    const docsDir = path.join(tempDir, "docs");
    mkdirSync(docsDir, { recursive: true });
    const filePath = path.join(docsDir, name);
    writeFileSync(filePath, content);
    return filePath;
  }

  async function submit(instance: Rag, paths: string | string[], opts?: { force?: boolean }) {
    const handle = await instance.submitDocuments(paths, opts);
    return await handle.wait();
  }

  beforeEach(async () => {
    tempDir = mkdtempSync(path.join(os.tmpdir(), "ayaka-rag-lifecycle-"));
    dataDir = path.join(tempDir, "kb");
    server = new FakeEmbeddingServer({ dimension: 8 });
    const started = await server.start();
    serverUrl = started.url;
    parser = new FakeParser();
    vectorStore = new FakeVectorStore();
    currentRag = null;
  });

  afterEach(async () => {
    if (currentRag !== null) {
      try {
        await currentRag.close();
      } catch {
        // Preserve the test failure that left the instance open.
      }
      currentRag = null;
    }
    await server.close();
    rmSync(tempDir, { recursive: true, force: true });
  });

  it("deletes by documentId and resolved path, reports missing targets, and transitions the last deletion to empty", async () => {
    const firstPath = writeDoc("a.pdf", "bytes-a");
    const secondPath = writeDoc("b.pdf", "bytes-b");
    parser.result = (source) => textResult(source, `searchable content for ${source.filename}`);
    const instance = await openRag();
    const first = await submit(instance, firstPath);
    const second = await submit(instance, secondPath);
    const firstId = first.items[0]?.documentId;
    const secondId = second.items[0]?.documentId;
    if (firstId === undefined || secondId === undefined) {
      throw new Error("expected document ids");
    }
    expect(await instance.getDocument(firstId)).toMatchObject({ version: 1 });
    expect(await instance.getDocument(secondId)).toMatchObject({ version: 1 });
    expect(sqliteCounts(dataDir)).toEqual({ documents: 2, chunks: 2, fts: 2, manifest: 1 });

    const relativeSecondPath = path.relative(process.cwd(), secondPath);
    const missingPath = path.join(tempDir, "missing.pdf");
    const result = await instance.deleteDocuments({
      documentIds: [firstId, "doc-missing"],
      paths: [relativeSecondPath, missingPath],
    });
    expect(result.deleted).toEqual([
      { documentId: firstId, sourcePath: firstPath, version: 1 },
      { documentId: secondId, sourcePath: secondPath, version: 1 },
    ]);
    expect(result.missing).toEqual([
      { kind: "documentId", value: "doc-missing" },
      { kind: "path", value: missingPath },
    ]);

    expect(await instance.getDocument(firstId)).toBeNull();
    expect(await instance.getDocument(secondId)).toBeNull();
    expect(await instance.listDocuments()).toEqual([]);
    expect(vectorStore.points.size).toBe(0);
    expect(existsSync(path.join(dataDir, "artifacts", "sources", firstId))).toBe(false);
    expect(existsSync(path.join(dataDir, "artifacts", "sources", secondId))).toBe(false);
    expect(sqliteCounts(dataDir)).toEqual({ documents: 0, chunks: 0, fts: 0, manifest: 0 });

    const status = await instance.status();
    expect(status.state).toBe("empty");
    expect(status.manifest).toBeNull();
    expect(status.indexVersion).toBeNull();
    expect(status.counts.documents).toBe(0);
    expect(status.counts.chunks).toBe(0);
    await expectError(instance.search("searchable"), IndexNotReadyError, "index_missing");
  });

  it("updates manifest, FTS, vectors, and artifacts when deleting one of multiple documents", async () => {
    const firstPath = writeDoc("a.pdf", "bytes-a");
    const secondPath = writeDoc("b.pdf", "bytes-b");
    parser.result = (source) =>
      textResult(
        source,
        source.filename === "a.pdf" ? "alpha zebra apples content" : "beta bananas content",
      );
    const instance = await openRag();
    const first = await submit(instance, firstPath);
    const second = await submit(instance, secondPath);
    const firstId = first.items[0]?.documentId;
    const secondId = second.items[0]?.documentId;
    if (firstId === undefined || secondId === undefined) {
      throw new Error("expected document ids");
    }
    const before = await instance.status();
    const result = await instance.deleteDocuments({ paths: [firstPath] });
    expect(result).toEqual({
      deleted: [{ documentId: firstId, sourcePath: firstPath, version: 1 }],
      missing: [],
    });
    expect(await instance.listDocuments()).toEqual([
      expect.objectContaining({ id: secondId, sourcePath: secondPath, version: 1 }),
    ]);
    expect(existsSync(path.join(dataDir, "artifacts", "sources", firstId))).toBe(false);
    expect(existsSync(path.join(dataDir, "artifacts", "sources", secondId))).toBe(true);
    expect(sqliteCounts(dataDir)).toEqual({ documents: 1, chunks: 1, fts: 1, manifest: 1 });
    expect(vectorStore.points.size).toBe(1);
    expect([...vectorStore.points.values()].every((point) => point.documentId === secondId)).toBe(
      true,
    );

    const status = await instance.status();
    expect(status.state).toBe("ready");
    expect(status.issues).toEqual([]);
    expect(status.counts).toMatchObject({ documents: 1, chunks: 1 });
    expect(status.manifest?.counts).toEqual({ documents: 1, chunks: 1 });
    expect(status.indexVersion).not.toBe(before.indexVersion);
    expect(status.indexVersion).toBe(status.manifest?.indexVersion);

    const remaining = await instance.search("bananas");
    expect(remaining.hits[0]?.citation.documentId).toBe(secondId);
    const removed = await instance.search("zebra");
    expect(removed.hits.every((hit) => hit.citation.documentId !== firstId)).toBe(true);
    expect(removed.hits.some((hit) => hit.content.includes("zebra"))).toBe(false);
  });

  it("returns only missing entries when no targets exist and requires the ingest write lock", async () => {
    const file = writeDoc("locked.pdf", "locked-bytes");
    parser.result = (source) => textResult(source, "locked apples content");
    const instance = await openRag();
    const report = await submit(instance, file);
    const documentId = report.items[0]?.documentId;
    if (documentId === undefined) throw new Error("expected document id");

    const missingOnly = await instance.deleteDocuments({
      documentIds: ["doc-missing"],
      paths: [path.join(tempDir, "missing.pdf")],
    });
    expect(missingOnly).toEqual({
      deleted: [],
      missing: [
        { kind: "documentId", value: "doc-missing" },
        { kind: "path", value: path.join(tempDir, "missing.pdf") },
      ],
    });
    expect(await instance.getDocument(documentId)).not.toBeNull();

    const lock = new IngestWriteLock(dataDir);
    await lock.runExclusive("test-holder", async () => {
      await expectError(
        instance.deleteDocuments({ documentIds: [documentId] }),
        IngestLockedError,
        "ingest_locked",
      );
    });
    const deleted = await instance.deleteDocuments({ documentIds: [documentId] });
    expect(deleted.deleted).toEqual([{ documentId, sourcePath: file, version: 1 }]);
  });

  it("surfaces vector cleanup failures explicitly after the canonical delete", async () => {
    const file = writeDoc("vector-fail.pdf", "vector-bytes");
    parser.result = (source) => textResult(source, "vector failure apples content");
    const instance = await openRag();
    const report = await submit(instance, file);
    const documentId = report.items[0]?.documentId;
    if (documentId === undefined) throw new Error("expected document id");
    const cause = new VectorStoreError("delete failed", {
      code: "operation_failed",
      retryable: false,
    });
    vectorStore.deleteError = cause;

    const error = await expectError(
      instance.deleteDocuments({ documentIds: [documentId] }),
      VectorStoreError,
      "cleanup_failed",
    );
    expect((error as VectorStoreError).retryable).toBe(false);
    expect(error.cause).toBe(cause);
    expect(await instance.getDocument(documentId)).toBeNull();
    expect(sqliteCounts(dataDir)).toEqual({ documents: 0, chunks: 0, fts: 0, manifest: 0 });
  });

  it("validates delete targets strictly", async () => {
    const instance = await openRag();
    const invalidTargets: unknown[] = [
      undefined,
      null,
      [],
      {},
      { documentIds: [] },
      { paths: [] },
      { documentIds: [], paths: [] },
      { documentIds: "doc-1" },
      { paths: "a.pdf" },
      { documentIds: [1] },
      { documentIds: [""] },
      { paths: [""] },
      { paths: ["   "] },
      { unknown: ["x"] },
      { documentIds: ["doc-1"], extra: true },
    ];
    for (const targets of invalidTargets) {
      await expectError(instance.deleteDocuments(targets as never), InvalidArgumentError);
    }
  });

  it("serves document, table, and media resolution with validation and null misses", async () => {
    const file = writeDoc("media.pdf", "media-bytes");
    parser.result = (source) => mediaResult(source);
    const instance = await openRag();
    const report = await submit(instance, file);
    const documentId = report.items[0]?.documentId;
    if (documentId === undefined) throw new Error("expected document id");

    const documents = await instance.listDocuments();
    expect(documents.map((doc) => doc.id)).toEqual([documentId]);
    expect(documents[0]).toMatchObject({ id: documentId, version: 1, sourcePath: file });
    expect(await instance.getDocument(documentId)).toEqual(documents[0]);
    expect(await instance.getDocument("doc-missing")).toBeNull();

    const tableId = makeTableId(documentId, 1, 0);
    const resolvedTable = await instance.getTable(tableId);
    expect(resolvedTable?.table).toMatchObject({
      id: tableId,
      documentId,
      caption: "Summary",
      nRows: 2,
      nCols: 2,
      markdown: "| Metric | Values |\n|---|---|\n| Revenue | 100 |",
    });
    expect(resolvedTable?.cells.map((cell) => cell.id)).toEqual([
      makeTableCellId(tableId, 0, 0),
      makeTableCellId(tableId, 0, 1),
      makeTableCellId(tableId, 1, 0),
      makeTableCellId(tableId, 1, 1),
    ]);
    expect(resolvedTable?.cells[3]).toMatchObject({
      text: "100",
      numberValue: 100,
      rowHeaderPath: ["Revenue"],
      colHeaderPath: ["Values"],
    });
    expect(await instance.getTable("t-missing")).toBeNull();

    const asset = await instance.getMedia(documentId, "figure.png");
    expect(asset).toMatchObject({
      documentId,
      name: "figure.png",
      mimeType: "image/png",
    });
    expect(asset?.data).toEqual(new Uint8Array([9, 8, 7]));
    expect(await instance.getMedia(documentId, "missing.png")).toBeNull();
    expect(await instance.getMedia("doc-missing", "figure.png")).toBeNull();

    for (const [documentIdInput, assetName] of [
      ["", "figure.png"],
      ["   ", "figure.png"],
      ["../doc", "figure.png"],
      ["doc/../other", "figure.png"],
      [documentId, ""],
      [documentId, "  "],
      [documentId, "../figure.png"],
      [documentId, "..\\figure.png"],
      [documentId, ".."],
      [documentId, "/etc/passwd"],
      [documentId, "bad\u0000name"],
      [documentId, "bad\nname"],
      [123 as unknown as string, "figure.png"],
      [documentId, 42 as unknown as string],
    ] as Array<[string, string]>) {
      await expectError(instance.getMedia(documentIdInput, assetName), InvalidArgumentError);
    }
    for (const invalidId of ["", "   ", 123 as unknown as string]) {
      await expectError(instance.getDocument(invalidId), InvalidArgumentError);
      await expectError(instance.getTable(invalidId), InvalidArgumentError);
    }
  });

  it("rejects all new lifecycle/resolution APIs after close", async () => {
    const instance = await openRag();
    await instance.close();
    currentRag = null;
    for (const call of [
      () => instance.listDocuments(),
      () => instance.getDocument("doc-1"),
      () => instance.deleteDocuments({ documentIds: ["doc-1"] }),
      () => instance.getTable("t-1"),
      () => instance.getMedia("doc-1", "figure.png"),
    ]) {
      const error = await expectError(call(), AyakaRagError, "closed");
      expect(error.message).toContain("closed");
    }
  });

  it("removes all legacy v2 duplicate documents sharing a source_path by path", async () => {
    const file = writeDoc("legacy.pdf", "legacy-v1-bytes");
    parser.result = (source) => textResult(source, "current legacy content");
    const firstRag = await openRag();
    const report = await submit(firstRag, file);
    const currentId = report.items[0]?.documentId;
    if (currentId === undefined) throw new Error("expected current document id");
    await firstRag.close();
    currentRag = null;
    const legacy = await commitLegacyDuplicate(dataDir, file, "old legacy content");

    const instance = await openRag();
    expect((await instance.listDocuments()).map((doc) => doc.id).sort()).toEqual(
      [currentId, legacy.id].sort(),
    );
    const result = await instance.deleteDocuments({ paths: [file] });
    expect(result.deleted.map((item) => item.documentId).sort()).toEqual(
      [currentId, legacy.id].sort(),
    );
    expect(result.missing).toEqual([]);
    expect(await instance.listDocuments()).toEqual([]);
    const deletedVectorDocs = vectorStore.calls.delete.flat().map((ref) => ref.documentId);
    expect(deletedVectorDocs).toEqual(expect.arrayContaining([currentId, legacy.id]));
    expect((await instance.status()).state).toBe("empty");
  });

  it("replaces all legacy v2 duplicate documents sharing a source_path on re-ingest", async () => {
    const file = writeDoc("legacy-update.pdf", "legacy-update-v1");
    parser.result = (source) => textResult(source, "initial legacy update content");
    const firstRag = await openRag();
    const report = await submit(firstRag, file);
    const oldCurrentId = report.items[0]?.documentId;
    if (oldCurrentId === undefined) throw new Error("expected current document id");
    await firstRag.close();
    currentRag = null;
    const legacy = await commitLegacyDuplicate(dataDir, file, "stale legacy content");

    writeFileSync(file, "legacy-update-v2");
    parser.result = (source) => textResult(source, "fresh replacement content");
    const instance = await openRag();
    const second = await submit(instance, file);
    const newId = second.items[0]?.documentId;
    if (newId === undefined) throw new Error("expected replacement document id");
    expect(newId).not.toBe(oldCurrentId);
    expect(newId).not.toBe(legacy.id);
    expect(await instance.getDocument(oldCurrentId)).toBeNull();
    expect(await instance.getDocument(legacy.id)).toBeNull();
    const documents = await instance.listDocuments();
    expect(documents).toHaveLength(1);
    expect(documents[0]).toMatchObject({ id: newId, version: 2, sourcePath: file });
    const deletedVectorDocs = vectorStore.calls.delete.flat().map((ref) => ref.documentId);
    expect(deletedVectorDocs).toEqual(expect.arrayContaining([oldCurrentId, legacy.id]));
    expect(existsSync(path.join(dataDir, "artifacts", "sources", oldCurrentId))).toBe(false);
    expect([...vectorStore.points.values()].every((point) => point.documentId === newId)).toBe(
      true,
    );
  });

  it("canonicalizes custom Parser image asset names consistently for citation and getMedia", async () => {
    const file = writeDoc("asset-name.pdf", "asset-name-bytes");
    parser.result = (source) => {
      const imageBlockId = makeBlockId(source.documentId, 1, 0);
      return {
        ...textResult(source, "unused"),
        blocks: [
          {
            id: imageBlockId,
            documentId: source.documentId,
            pageIndex: 1,
            orderIndex: 0,
            type: "image",
            text: "alpha diagram caption",
            sectionPath: ["Figures"],
            bbox: null,
            level: null,
            metadata: {
              figureId: makeFigureId(source.documentId, 1, 0),
              image_asset: "fig/1.png",
            },
          },
        ],
        imageAssets: [
          {
            blockId: imageBlockId,
            name: "fig/1.png",
            mimeType: "image/png",
            data: new Uint8Array([7, 6, 5]),
          },
        ],
      };
    };
    const instance = await openRag();
    const report = await submit(instance, file);
    const documentId = report.items[0]?.documentId;
    if (documentId === undefined) throw new Error("expected document id");
    const result = await instance.search("alpha diagram", { topK: 1 });
    const media = result.hits[0]?.citation.media?.[0];
    expect(media?.assetName).toBe("1.png");
    const asset = await instance.getMedia(documentId, media?.assetName ?? "");
    expect(asset).toMatchObject({ documentId, name: "1.png", mimeType: "image/png" });
    expect(asset?.data).toEqual(new Uint8Array([7, 6, 5]));
  });

  it("assigns unique names to conflicting Parser image assets without overwriting bytes", async () => {
    const file = writeDoc("asset-conflict.pdf", "asset-conflict-bytes");
    const specs = [
      { name: "a/fig.png", text: "alpha diagram caption", bytes: new Uint8Array([7, 6, 5]) },
      { name: "b/fig.png", text: "beta diagram caption", bytes: new Uint8Array([4, 3, 2]) },
      { name: "c/fig-2.png", text: "gamma diagram caption", bytes: new Uint8Array([1, 9, 8]) },
    ];
    parser.result = (source) => {
      const blocks: Block[] = specs.map((spec, index) => ({
        id: makeBlockId(source.documentId, 1, index),
        documentId: source.documentId,
        pageIndex: 1,
        orderIndex: index,
        type: "image",
        text: spec.text,
        sectionPath: ["Figures"],
        bbox: null,
        level: null,
        metadata: {
          figureId: makeFigureId(source.documentId, 1, index),
          image_asset: spec.name,
        },
      }));
      return {
        ...textResult(source, "unused"),
        blocks,
        imageAssets: specs.map((spec, index) => ({
          blockId: blocks[index]?.id ?? "",
          name: spec.name,
          mimeType: "image/png",
          data: spec.bytes,
        })),
      };
    };
    const instance = await openRag();
    const report = await submit(instance, file);
    const documentId = report.items[0]?.documentId;
    if (documentId === undefined) throw new Error("expected document id");

    const expectedAssets = [
      {
        blockId: makeBlockId(documentId, 1, 0),
        assetName: "fig.png",
        query: "alpha diagram",
        bytes: specs[0]?.bytes,
      },
      {
        blockId: makeBlockId(documentId, 1, 1),
        assetName: "fig-2.png",
        query: "beta diagram",
        bytes: specs[1]?.bytes,
      },
      {
        blockId: makeBlockId(documentId, 1, 2),
        assetName: "fig-3.png",
        query: "gamma diagram",
        bytes: specs[2]?.bytes,
      },
    ];
    const db = new Database(path.join(dataDir, "ayaka.sqlite3"));
    try {
      for (const expected of expectedAssets) {
        const row = db
          .prepare("SELECT metadata_json FROM blocks WHERE id = ?")
          .get(expected.blockId) as { metadata_json: string } | undefined;
        expect(row, expected.blockId).toBeDefined();
        const metadata = JSON.parse(row?.metadata_json ?? "{}") as Record<string, unknown>;
        expect(metadata.image_asset, expected.blockId).toBe(expected.assetName);

        const result = await instance.search(expected.query, { topK: 5 });
        const hit = result.hits.find(
          (candidate) => candidate.citation.media?.[0]?.blockId === expected.blockId,
        );
        const media = hit?.citation.media?.[0];
        expect(media?.blockId, expected.query).toBe(expected.blockId);
        expect(media?.assetName, expected.query).toBe(expected.assetName);
        expect(media?.mimeType, expected.query).toBe("image/png");
        const asset = await instance.getMedia(documentId, expected.assetName);
        expect(asset).toMatchObject({
          documentId,
          name: expected.assetName,
          mimeType: "image/png",
        });
        expect(asset?.data).toEqual(expected.bytes);
      }
    } finally {
      db.close();
    }
  });
});
