import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import { expect } from "vitest";
import type { Block, ImageAsset, ParseResult, ParserSource } from "../../../src/adapters.js";
import { Rag } from "../../../src/client.js";
import type { RagConfig, RagDependencies } from "../../../src/contracts/config.js";
import type { Table, TableCell } from "../../../src/contracts/documents.js";
import type { Chunk } from "../../../src/domain/chunks.js";
import type { StoredDocument } from "../../../src/domain/documents.js";
import {
  makeBlockId,
  makeChunkContentHash,
  makeChunkId,
  makeDocumentId,
  makeFigureId,
  makeTableCellId,
  makeTableId,
  sha256Hex,
} from "../../../src/domain/ids.js";
import { NORMALIZER_VERSION } from "../../../src/domain/versions.js";
import { EvidenceStore } from "../../../src/storage/evidence/index.js";
import { openDatabase } from "../../../src/storage/sqlite.js";
import { FakeEmbeddingServer } from "../../fakes/fake-embedding-server.js";
import { FakeParser } from "../../fakes/fake-parser.js";
import { FakeVectorStore } from "../../fakes/fake-vector-store.js";

export function textResult(source: ParserSource, text: string): ParseResult {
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

export function mediaResult(source: ParserSource): ParseResult {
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

export function sqliteCounts(dataDir: string): {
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

export async function expectError(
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

export async function commitLegacyDuplicate(
  dataDir: string,
  sourcePath: string,
  text: string,
): Promise<StoredDocument> {
  const db = openDatabase(path.join(dataDir, "ayaka.sqlite3"));
  try {
    const store = new EvidenceStore(db);
    const manifest = store.getManifest();
    if (manifest === null || manifest.projections === undefined) {
      throw new Error("expected existing manifest before adding legacy duplicate");
    }
    const sourceHash = sha256Hex(`legacy-${text}`);
    const documentId = makeDocumentId(sourceHash);
    const document: StoredDocument = {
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

export function createDocumentLifecycleHarness() {
  let tempDir = "";
  let dataDir = "";
  let server: FakeEmbeddingServer;
  let serverUrl = "";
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

  async function setup() {
    tempDir = mkdtempSync(path.join(os.tmpdir(), "ayaka-rag-lifecycle-"));
    dataDir = path.join(tempDir, "kb");
    server = new FakeEmbeddingServer({ dimension: 8 });
    const started = await server.start();
    serverUrl = started.url;
    parser = new FakeParser();
    vectorStore = new FakeVectorStore();
    currentRag = null;
    return { tempDir, dataDir, server, serverUrl, parser, vectorStore };
  }

  async function cleanup(): Promise<void> {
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
  }

  return {
    get currentRag() {
      return currentRag;
    },
    set currentRag(value: Rag | null) {
      currentRag = value;
    },
    setup,
    cleanup,
    baseConfig,
    openRag,
    writeDoc,
    submit,
  };
}
