import Database from "better-sqlite3";
import type { VectorStore } from "../../../src/adapters.js";
import { PROJECTION_CONFIG } from "../../../src/config/index.js";
import { sha256Hex } from "../../../src/domain/ids.js";
import {
  addDigestContribution,
  computeDocumentDigestContribution,
  emptyDigestState,
} from "../../../src/storage/digests.js";
import { MIGRATIONS } from "../../../src/storage/migrations.js";
import { createTempDirHarness } from "../../helpers/temp-dir.js";

export const ZERO_SUM = "0".repeat(64);

export function v4SchemaSql(): string {
  return MIGRATIONS.slice(0, 4)
    .map((migration) => migration.sql)
    .join("\n");
}

export function manifestJson(input: {
  documents: number;
  chunks: number;
  builtAt?: string;
  corpusHash?: string;
  chunkHash?: string;
  denseTextHash?: string;
  indexVersion?: string;
}): string {
  return JSON.stringify({
    manifestVersion: 1,
    indexVersion: input.indexVersion ?? "old-index-version",
    corpusHash: input.corpusHash ?? "old-corpus-hash",
    chunkHash: input.chunkHash ?? "old-chunk-hash",
    denseTextHash: input.denseTextHash ?? "old-dense-hash",
    chunking: { strategy: "section_max", maxChars: 1800, maxEmbeddingChars: 12000 },
    chunkingHash: "chunking-hash-v4",
    embedding: {
      model: "embed-model",
      normalize: true,
      dimension: 4,
      maxInputChars: 12000,
      queryPrefix: "",
      documentPrefix: "",
    },
    vectorStore: { name: "fake-vector", collection: "fake_chunks" },
    lexical: {
      backend: "fts5_word_bm25",
      tokenizer: "porter unicode61",
      k1: 1.2,
      b: 0.75,
    },
    counts: { documents: input.documents, chunks: input.chunks },
    projections: PROJECTION_CONFIG,
    builtAt: input.builtAt ?? "2026-12-24T00:00:00Z",
  });
}

export function insertV4Document(
  db: Database.Database,
  input: { id: string; sourceHash: string; title?: string; metadata?: string },
): void {
  db.prepare(
    `INSERT INTO documents (
       id, version, source_path, source_hash, filename, title, page_count,
       parser_version, parser_fingerprint, normalizer_version, created_at, metadata_json,
       user_metadata_json
     ) VALUES (?, 1, ?, ?, ?, ?, 1, 'mineru-2026', 'fp', '2', '2026-12-24T00:00:00Z', ?, '{}')`,
  ).run(
    input.id,
    `/tmp/${input.id}.pdf`,
    input.sourceHash,
    `${input.id}.pdf`,
    input.title ?? `Title ${input.id}`,
    input.metadata ?? "{}",
  );
}

export function insertV4Chunk(
  db: Database.Database,
  input: {
    id: string;
    documentId: string;
    chunkIndex: number;
    text: string;
    embeddingText?: string;
    sectionPath?: string[];
    contentHash?: string;
    chunkType?: string;
    tableId?: string | null;
    rowIndex?: number | null;
  },
): void {
  db.prepare(
    `INSERT INTO chunks (
       id, document_id, chunk_index, text, embedding_text, page_start, page_end,
       section_path, block_ids, chunk_type, content_hash, table_id, cell_ids,
       row_index, header_path, unit, metadata_json
     ) VALUES (?, ?, ?, ?, ?, 1, 1, ?, '[]', ?, ?, ?, '[]', ?, '[]', '', '{}')`,
  ).run(
    input.id,
    input.documentId,
    input.chunkIndex,
    input.text,
    input.embeddingText ?? input.text,
    JSON.stringify(input.sectionPath ?? ["Section"]),
    input.chunkType ?? "text",
    input.contentHash ?? sha256Hex(input.text),
    input.tableId ?? null,
    input.rowIndex ?? null,
  );
}

export function insertV4Scaffolding(db: Database.Database): void {
  db.prepare(
    `INSERT INTO lexical_projection_meta
       (table_name, backend, tokenizer, k1, b, chunk_hash, updated_at)
     VALUES ('chunks_fts_word', 'fts5_word_bm25', 'porter unicode61', 1.2, 0.75, 'old-lexical-hash', '2026-12-24T00:00:00Z')`,
  ).run();
  db.prepare(
    `INSERT INTO chunks_fts_word (chunk_id, document_id, text, section_path, doc_title)
     VALUES ('old-chunk', 'old-doc', 'stale lexical row', 'stale', 'stale')`,
  ).run();
}

export function expectedStateAndContributions(
  documents: Array<{ id: string; sourceHash: string }>,
  chunksByDocument: Map<
    string,
    Array<{ id: string; chunkIndex: number; contentHash: string; embeddingText: string }>
  >,
): ReturnType<typeof emptyDigestState> {
  let state = emptyDigestState();
  for (const document of documents) {
    const chunks = [...(chunksByDocument.get(document.id) ?? [])].sort(
      (left, right) => left.chunkIndex - right.chunkIndex,
    );
    const contribution = computeDocumentDigestContribution({
      document: { id: document.id, sourceHash: document.sourceHash },
      chunks: chunks.map((chunk) => ({
        id: chunk.id,
        contentHash: chunk.contentHash,
        embeddingText: chunk.embeddingText,
      })),
    });
    state = addDigestContribution(state, contribution);
  }
  return state;
}

export function createV4DatabaseWithData(dbPath: string): {
  documents: Array<{ id: string; sourceHash: string }>;
  chunksByDocument: Map<
    string,
    Array<{ id: string; chunkIndex: number; contentHash: string; embeddingText: string }>
  >;
  oldManifestJson: string;
} {
  const raw = new Database(dbPath);
  try {
    raw.exec(v4SchemaSql());
    raw.pragma("user_version = 4");
    const doc1 = { id: "doc-v4-1", sourceHash: sha256Hex("source-doc-v4-1") };
    const doc2 = { id: "doc-v4-2", sourceHash: sha256Hex("source-doc-v4-2") };
    insertV4Document(raw, { ...doc1, title: "Migration Doc One" });
    insertV4Document(raw, { ...doc2, title: "Migration Doc Two" });
    raw
      .prepare(`INSERT INTO pages (document_id, page_index, width, height) VALUES (?, 1, 612, 792)`)
      .run(doc1.id);
    raw
      .prepare(
        `INSERT INTO tables (
             id, block_id, document_id, page_index, bbox, caption, footnotes,
             n_rows, n_cols, header_rows, header_cols, html, markdown, unit, scale
           ) VALUES (?, 'b-table', ?, 1, NULL, 'Cap', '[]', 2, 2, 1, 0, '<table></table>', '', '', 1)`,
      )
      .run("t-v4-1", doc1.id);
    raw
      .prepare(
        `INSERT INTO table_cells (
             id, table_id, document_id, row_index, col_index, row_span, col_span,
             text, is_header, row_header_path, col_header_path, normalized_text,
             number_value, unit, scale
           ) VALUES ('cell-v4-1', 't-v4-1', ?, 0, 0, 1, 1, 'Header', 1, '[]', '[]', '', NULL, '', 1)`,
      )
      .run(doc1.id);
    const chunks = [
      {
        id: "c-v4-1-0",
        documentId: doc1.id,
        chunkIndex: 0,
        text: "alpha zebra content",
        embeddingText: "embed alpha zebra",
        contentHash: sha256Hex("alpha zebra content"),
        sectionPath: ["Intro"],
      },
      {
        id: "c-v4-1-1",
        documentId: doc1.id,
        chunkIndex: 1,
        text: "beta content",
        embeddingText: "embed beta",
        contentHash: sha256Hex("beta content"),
        sectionPath: ["Intro", "Details"],
      },
    ];
    for (const chunk of chunks) {
      insertV4Chunk(raw, chunk);
    }
    insertV4Scaffolding(raw);
    const oldManifestJson = manifestJson({ documents: 2, chunks: 2 });
    raw
      .prepare("INSERT INTO index_manifest (id, manifest_json, updated_at) VALUES (1, ?, ?)")
      .run(oldManifestJson, "2026-12-24T00:00:00Z");
    const chunksByDocument = new Map<
      string,
      Array<{ id: string; chunkIndex: number; contentHash: string; embeddingText: string }>
    >();
    chunksByDocument.set(
      doc1.id,
      chunks.map((chunk) => ({
        id: chunk.id,
        chunkIndex: chunk.chunkIndex,
        contentHash: chunk.contentHash ?? sha256Hex(chunk.text),
        embeddingText: chunk.embeddingText ?? chunk.text,
      })),
    );
    chunksByDocument.set(doc2.id, []);
    return {
      documents: [doc1, doc2],
      chunksByDocument,
      oldManifestJson,
    };
  } finally {
    raw.close();
  }
}

export function fakeVectorStore(
  refs: Array<{
    documentId: string;
    chunkId: string;
    vectorHash: string;
  }>,
): VectorStore {
  return {
    name: "fake-vector",
    collection: "fake_chunks",
    ensureCollection: async () => {},
    upsert: async () => {},
    search: async () => [],
    delete: async () => {},
    count: async () => refs.length,
    listPointRefs: async () => refs,
    close: async () => {},
  };
}

export function createSchemaV5Harness() {
  const tempDir = createTempDirHarness("ayaka-rag-schema-v5-");
  function setup() {
    const workDir = tempDir.setup().workDir;
    return { workDir };
  }
  function cleanup(): void {
    tempDir.cleanup();
  }
  return { setup, cleanup };
}
