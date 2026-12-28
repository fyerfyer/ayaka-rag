import { EMBEDDING_DEFAULTS } from "../config/defaults.js";
import { StorageError } from "../errors.js";
import { errorMessage } from "../logging.js";
import type {
  Block,
  Chunk,
  Document,
  IndexManifest,
  IndexProjectionInfo,
  KBCounts,
  Page,
  SearchFilters,
  Table,
  TableCell,
  UserMetadata,
} from "../models.js";
import { sha256Hex, stableHashWithLength, utcNow } from "../models.js";
import { buildChunkFilterSql, metadataDocumentClauses } from "./chunk-filters.js";
import { assertIndexCompatible } from "./index-compat.js";
import { readManifest, writeManifest } from "./manifest.js";
import {
  type BlockRow,
  type ChunkRow,
  type DocumentRow,
  mapBlockRow,
  mapChunkRow,
  mapDocumentRow,
  mapPageRow,
  mapTableCellRow,
  mapTableRow,
  type PageRow,
  type TableCellRow,
  type TableRow,
} from "./rows.js";
import {
  canonicalJson,
  type Db,
  LEXICAL_BACKEND,
  LEXICAL_BM25_B,
  LEXICAL_BM25_K1,
  LEXICAL_TOKENIZER,
  rebuildLexicalProjectionRows,
  sqliteChunkHash,
  withTransaction,
} from "./sqlite.js";

export interface CommitDocumentInput {
  document: Document;
  pages: Page[];
  blocks: Block[];
  tables: Table[];
  cells: TableCell[];
  chunks: Chunk[];
  chunking: IndexManifest["chunking"];
  chunkingHash: string;
  embedding: IndexManifest["embedding"];
  vectorStore: IndexManifest["vectorStore"];
  projections: IndexProjectionInfo;
}

interface OldChunkRef {
  chunkId: string;
  vectorHash: string;
}

interface ReplacedOldChunkRef {
  documentId: string;
  chunkId: string;
  vectorHash: string;
}

interface CommitDocumentResult {
  manifest: IndexManifest;
  oldChunks: OldChunkRef[];
  replaced: boolean;
  replacedOldChunks: ReplacedOldChunkRef[];
  replacedDocumentIds: string[];
}

interface DeleteDocumentsResult {
  deleted: Document[];
  vectorRefs: Array<{ documentId: string; chunkId: string; vectorHash: string }>;
}

function computeIndexVersion(input: {
  embeddingModel: string;
  vectorStoreName: string;
  vectorStoreCollection: string | null;
  corpusHash: string;
  chunkHash: string;
  denseTextHash: string;
  chunkingHash: string;
  embeddingDimension: number;
}): string {
  return stableHashWithLength(
    32,
    input.embeddingModel,
    input.vectorStoreName,
    input.vectorStoreCollection,
    input.corpusHash,
    input.chunkHash,
    input.denseTextHash,
    input.chunkingHash,
    input.embeddingDimension,
    LEXICAL_BACKEND,
    LEXICAL_TOKENIZER,
  );
}

export class EvidenceStore {
  private readonly db: Db;

  constructor(db: Db) {
    this.db = db;
  }

  private wrap<T>(action: () => T): T {
    try {
      return action();
    } catch (error) {
      if (error instanceof StorageError) throw error;
      throw new StorageError(`SQLite operation failed: ${errorMessage(error)}`, {
        code: "sqlite_error",
        cause: error,
      });
    }
  }

  getDocument(documentId: string): Document | null {
    return this.wrap(() => {
      const row = this.db.prepare("SELECT * FROM documents WHERE id = ?").get(documentId) as
        | DocumentRow
        | undefined;
      return row ? mapDocumentRow(row) : null;
    });
  }

  getDocumentByHash(sourceHash: string): Document | null {
    return this.wrap(() => {
      const row = this.db
        .prepare("SELECT * FROM documents WHERE source_hash = ?")
        .get(sourceHash) as DocumentRow | undefined;
      return row ? mapDocumentRow(row) : null;
    });
  }

  getDocumentsBySourcePath(sourcePath: string): Document[] {
    return this.wrap(() => {
      const rows = this.db
        .prepare(
          `SELECT * FROM documents
           WHERE source_path = ?
           ORDER BY version DESC, created_at DESC, id DESC`,
        )
        .all(sourcePath) as DocumentRow[];
      return rows.map(mapDocumentRow);
    });
  }

  getDocumentBySourcePath(sourcePath: string): Document | null {
    return this.getDocumentsBySourcePath(sourcePath)[0] ?? null;
  }

  listDocuments(): Document[] {
    return this.wrap(() => {
      const rows = this.db
        .prepare("SELECT * FROM documents ORDER BY source_path, id")
        .all() as DocumentRow[];
      return rows.map(mapDocumentRow);
    });
  }

  upsertDocument(doc: Document): void {
    this.wrap(() => this.upsertDocumentRaw(doc));
  }

  replacePages(documentId: string, pages: Page[]): void {
    withTransaction(this.db, () => this.replacePagesRaw(documentId, pages));
  }

  getPages(documentId: string): Page[] {
    return this.wrap(() => {
      const rows = this.db
        .prepare("SELECT * FROM pages WHERE document_id = ? ORDER BY page_index")
        .all(documentId) as PageRow[];
      return rows.map(mapPageRow);
    });
  }

  replaceBlocks(documentId: string, blocks: Block[]): void {
    withTransaction(this.db, () => this.replaceBlocksRaw(documentId, blocks));
  }

  getBlocks(documentId: string): Block[] {
    return this.wrap(() => {
      const rows = this.db
        .prepare("SELECT * FROM blocks WHERE document_id = ? ORDER BY page_index, order_index, id")
        .all(documentId) as BlockRow[];
      return rows.map(mapBlockRow);
    });
  }

  replaceTables(documentId: string, tables: Table[], cells: TableCell[]): void {
    withTransaction(this.db, () => this.replaceTablesRaw(documentId, tables, cells));
  }

  getTables(documentId?: string): Table[] {
    return this.wrap(() => {
      const rows =
        documentId === undefined
          ? (this.db
              .prepare("SELECT * FROM tables ORDER BY document_id, page_index, id")
              .all() as TableRow[])
          : (this.db
              .prepare("SELECT * FROM tables WHERE document_id = ? ORDER BY page_index, id")
              .all(documentId) as TableRow[]);
      return rows.map(mapTableRow);
    });
  }

  getTable(tableId: string): Table | null {
    return this.wrap(() => {
      const row = this.db.prepare("SELECT * FROM tables WHERE id = ?").get(tableId) as
        | TableRow
        | undefined;
      return row ? mapTableRow(row) : null;
    });
  }

  getTableCells(tableId: string): TableCell[] {
    return this.wrap(() => {
      const rows = this.db
        .prepare("SELECT * FROM table_cells WHERE table_id = ? ORDER BY row_index, col_index, id")
        .all(tableId) as TableCellRow[];
      return rows.map(mapTableCellRow);
    });
  }

  getAllTableCells(): TableCell[] {
    return this.wrap(() => {
      const rows = this.db
        .prepare(
          `SELECT * FROM table_cells
           ORDER BY document_id, table_id, row_index, col_index, id`,
        )
        .all() as TableCellRow[];
      return rows.map(mapTableCellRow);
    });
  }

  replaceChunks(documentId: string, chunks: Chunk[]): void {
    withTransaction(this.db, () => this.replaceChunksRaw(documentId, chunks));
  }

  getChunks(documentId?: string): Chunk[] {
    return this.wrap(() => {
      const rows =
        documentId === undefined
          ? (this.db
              .prepare("SELECT * FROM chunks ORDER BY document_id, chunk_index")
              .all() as ChunkRow[])
          : (this.db
              .prepare("SELECT * FROM chunks WHERE document_id = ? ORDER BY chunk_index")
              .all(documentId) as ChunkRow[]);
      return rows.map(mapChunkRow);
    });
  }

  getChunk(chunkId: string): Chunk | null {
    return this.wrap(() => {
      const row = this.db.prepare("SELECT * FROM chunks WHERE id = ?").get(chunkId) as
        | ChunkRow
        | undefined;
      return row ? mapChunkRow(row) : null;
    });
  }

  getChunksByIds(ids: string[]): Chunk[] {
    if (ids.length === 0) return [];
    return this.wrap(() => {
      const placeholders = ids.map(() => "?").join(", ");
      const rows = this.db
        .prepare(`SELECT * FROM chunks WHERE id IN (${placeholders})`)
        .all(...ids) as ChunkRow[];
      const byId = new Map<string, Chunk>();
      for (const row of rows) {
        const chunk = mapChunkRow(row);
        byId.set(chunk.id, chunk);
      }
      const result: Chunk[] = [];
      for (const id of ids) {
        const chunk = byId.get(id);
        if (chunk !== undefined) result.push(chunk);
      }
      return result;
    });
  }

  getAdjacentChunks(documentId: string, chunkIndex: number, window = 1): Chunk[] {
    return this.wrap(() => {
      const row = this.db
        .prepare(
          `SELECT * FROM chunks
           WHERE document_id = ?
             AND chunk_index BETWEEN ? AND ?
             AND chunk_index != ?
           ORDER BY ABS(chunk_index - ?) ASC, chunk_index ASC, id ASC`,
        )
        .all(
          documentId,
          chunkIndex - window,
          chunkIndex + window,
          chunkIndex,
          chunkIndex,
        ) as ChunkRow[];
      return row.map(mapChunkRow);
    });
  }

  getTableRowChunks(tableId: string, rowIndex: number, window = 1): Chunk[] {
    return this.wrap(() => {
      const rows = this.db
        .prepare(
          `SELECT * FROM chunks
           WHERE chunk_type = 'table_row'
             AND table_id = ?
             AND row_index IS NOT NULL
             AND row_index BETWEEN ? AND ?
             AND row_index != ?
           ORDER BY ABS(row_index - ?) ASC, row_index ASC, id ASC`,
        )
        .all(tableId, rowIndex - window, rowIndex + window, rowIndex, rowIndex) as ChunkRow[];
      return rows.map(mapChunkRow);
    });
  }

  hasChunksMatchingFilters(filters: SearchFilters): boolean {
    const { clauses, params } = buildChunkFilterSql(filters, "chunks");
    return this.wrap(() => {
      const where = clauses.length > 0 ? ` WHERE ${clauses.join(" AND ")}` : "";
      const row = this.db
        .prepare(`SELECT 1 AS matched FROM chunks${where} LIMIT 1`)
        .get(...params) as { matched: number } | undefined;
      return row !== undefined;
    });
  }

  getDocumentIdsByMetadata(metadata: UserMetadata): string[] {
    const { clauses, params } = metadataDocumentClauses(metadata, "documents");
    const where = clauses.length > 0 ? ` WHERE ${clauses.join(" AND ")}` : "";
    return this.wrap(() => {
      const rows = this.db
        .prepare(`SELECT id FROM documents${where} ORDER BY id`)
        .all(...params) as Array<{ id: string }>;
      return rows.map((row) => row.id);
    });
  }

  counts(): KBCounts {
    return this.wrap(() => {
      const row = this.db
        .prepare(
          `SELECT
             (SELECT COUNT(*) FROM documents) AS documents,
             (SELECT COUNT(*) FROM pages) AS pages,
             (SELECT COUNT(*) FROM blocks) AS blocks,
             (SELECT COUNT(*) FROM tables) AS tables,
             (SELECT COUNT(*) FROM table_cells) AS table_cells,
             (SELECT COUNT(*) FROM chunks) AS chunks`,
        )
        .get() as {
        documents: number;
        pages: number;
        blocks: number;
        tables: number;
        table_cells: number;
        chunks: number;
      };
      return {
        documents: row.documents,
        pages: row.pages,
        blocks: row.blocks,
        tables: row.tables,
        tableCells: row.table_cells,
        chunks: row.chunks,
      };
    });
  }

  corpusHash(): string {
    return this.wrap(() => {
      const documents = this.db
        .prepare("SELECT id, source_hash FROM documents ORDER BY id")
        .all() as Array<{ id: string; source_hash: string }>;
      const chunks = this.db
        .prepare("SELECT id, content_hash FROM chunks ORDER BY id")
        .all() as Array<{ id: string; content_hash: string }>;
      const documentPart = documents
        .map((document) => `${document.id}:${document.source_hash}`)
        .join("\n");
      const chunkPart = chunks.map((chunk) => `${chunk.id}:${chunk.content_hash}`).join("\n");
      return stableHashWithLength(64, documentPart, chunkPart);
    });
  }

  chunkHash(): string {
    return this.wrap(() => sqliteChunkHash(this.db));
  }

  denseTextHash(): string {
    return this.wrap(() => {
      const rows = this.db
        .prepare("SELECT embedding_text FROM chunks ORDER BY document_id, chunk_index")
        .all() as Array<{ embedding_text: string }>;
      return stableHashWithLength(64, rows.map((row) => row.embedding_text).join("\n"));
    });
  }

  getManifest(): IndexManifest | null {
    return this.wrap(() => readManifest(this.db));
  }

  setManifest(manifest: IndexManifest): void {
    this.wrap(() => writeManifest(this.db, manifest));
  }

  commitDocument(
    input: CommitDocumentInput & { replaceDocumentIds?: string[] },
  ): CommitDocumentResult {
    return withTransaction(this.db, () => {
      const documentId = input.document.id;
      const embedding: IndexManifest["embedding"] = {
        model: input.embedding.model,
        normalize: input.embedding.normalize,
        dimension: input.embedding.dimension,
        maxInputChars: input.embedding.maxInputChars ?? EMBEDDING_DEFAULTS.maxInputChars,
        queryPrefix: input.embedding.queryPrefix ?? EMBEDDING_DEFAULTS.queryPrefix,
        documentPrefix: input.embedding.documentPrefix ?? EMBEDDING_DEFAULTS.documentPrefix,
      };
      const existingManifest = this.getManifest();
      if (existingManifest !== null) {
        assertIndexCompatible(existingManifest, {
          embeddingModel: embedding.model,
          embeddingNormalize: embedding.normalize,
          embeddingMaxInputChars: embedding.maxInputChars ?? EMBEDDING_DEFAULTS.maxInputChars,
          embeddingQueryPrefix: embedding.queryPrefix ?? EMBEDDING_DEFAULTS.queryPrefix,
          embeddingDocumentPrefix: embedding.documentPrefix ?? EMBEDDING_DEFAULTS.documentPrefix,
          embeddingDimension: existingManifest.counts.chunks > 0 ? embedding.dimension : undefined,
          chunkingHash: input.chunkingHash,
          projectionVersion: input.projections.version,
          projections: input.projections,
          vectorStore: input.vectorStore,
        });
      }
      const existing = this.db.prepare("SELECT id FROM documents WHERE id = ?").get(documentId) as
        | { id: string }
        | undefined;
      let replaced = existing !== undefined;
      let oldChunks: OldChunkRef[] = [];
      if (replaced) {
        oldChunks = this.collectOldChunkRefs(documentId);
      }

      const replacedOldChunks: ReplacedOldChunkRef[] = [];
      const replacedDocumentIds = [...new Set(input.replaceDocumentIds ?? [])].filter(
        (replaceDocumentId) => replaceDocumentId !== documentId,
      );
      for (const replaceDocumentId of replacedDocumentIds) {
        const oldDocument = this.db
          .prepare("SELECT id FROM documents WHERE id = ?")
          .get(replaceDocumentId) as { id: string } | undefined;
        if (oldDocument === undefined) {
          throw new StorageError(
            `Document ${replaceDocumentId} to replace does not exist in documents`,
            { code: "schema_mismatch" },
          );
        }
        replaced = true;
        for (const chunkRef of this.collectOldChunkRefs(replaceDocumentId)) {
          replacedOldChunks.push({ documentId: replaceDocumentId, ...chunkRef });
        }
        this.db.prepare("DELETE FROM documents WHERE id = ?").run(replaceDocumentId);
      }

      this.upsertDocumentRaw(input.document);
      this.replacePagesRaw(documentId, input.pages);
      this.replaceBlocksRaw(documentId, input.blocks);
      this.replaceTablesRaw(documentId, input.tables, input.cells);
      this.replaceChunksRaw(documentId, input.chunks);
      rebuildLexicalProjectionRows(this.db);

      const corpusHash = this.corpusHash();
      const chunkHash = this.chunkHash();
      const denseTextHash = this.denseTextHash();
      const counts = this.db
        .prepare(
          `SELECT
             (SELECT COUNT(*) FROM documents) AS documents,
             (SELECT COUNT(*) FROM chunks) AS chunks`,
        )
        .get() as { documents: number; chunks: number };

      const manifest: IndexManifest = {
        manifestVersion: 1,
        indexVersion: computeIndexVersion({
          embeddingModel: embedding.model,
          vectorStoreName: input.vectorStore.name,
          vectorStoreCollection: input.vectorStore.collection,
          corpusHash,
          chunkHash,
          denseTextHash,
          chunkingHash: input.chunkingHash,
          embeddingDimension: embedding.dimension,
        }),
        corpusHash,
        chunkHash,
        denseTextHash,
        chunking: input.chunking,
        chunkingHash: input.chunkingHash,
        embedding,
        vectorStore: input.vectorStore,
        lexical: {
          backend: LEXICAL_BACKEND,
          tokenizer: LEXICAL_TOKENIZER,
          k1: LEXICAL_BM25_K1,
          b: LEXICAL_BM25_B,
        },
        counts: { documents: counts.documents, chunks: counts.chunks },
        projections: input.projections,
        builtAt: utcNow(),
      };
      writeManifest(this.db, manifest);
      return { manifest, oldChunks, replaced, replacedOldChunks, replacedDocumentIds };
    });
  }

  deleteDocuments(documentIds: string[]): DeleteDocumentsResult {
    return withTransaction(this.db, () => {
      const deleted: Document[] = [];
      const vectorRefs: Array<{ documentId: string; chunkId: string; vectorHash: string }> = [];
      for (const documentId of documentIds) {
        const documentRow = this.db
          .prepare("SELECT * FROM documents WHERE id = ?")
          .get(documentId) as DocumentRow | undefined;
        if (documentRow === undefined) continue;
        deleted.push(mapDocumentRow(documentRow));
        const chunkRows = this.db
          .prepare(
            "SELECT id, embedding_text FROM chunks WHERE document_id = ? ORDER BY chunk_index",
          )
          .all(documentId) as Array<{ id: string; embedding_text: string }>;
        for (const chunk of chunkRows) {
          vectorRefs.push({
            documentId,
            chunkId: chunk.id,
            vectorHash: sha256Hex(chunk.embedding_text),
          });
        }
        this.db.prepare("DELETE FROM documents WHERE id = ?").run(documentId);
      }
      if (deleted.length === 0) {
        return { deleted, vectorRefs };
      }

      rebuildLexicalProjectionRows(this.db);
      const counts = this.db
        .prepare(
          `SELECT
             (SELECT COUNT(*) FROM documents) AS documents,
             (SELECT COUNT(*) FROM chunks) AS chunks`,
        )
        .get() as { documents: number; chunks: number };
      if (counts.chunks === 0) {
        this.db.prepare("DELETE FROM index_manifest WHERE id = 1").run();
        return { deleted, vectorRefs };
      }

      const existingManifest = this.getManifest();
      if (existingManifest === null) {
        throw new StorageError(
          "Index manifest is missing; cannot update manifest after document deletion",
          { code: "schema_mismatch" },
        );
      }
      const corpusHash = this.corpusHash();
      const chunkHash = this.chunkHash();
      const denseTextHash = this.denseTextHash();
      const manifest: IndexManifest = {
        ...existingManifest,
        indexVersion: computeIndexVersion({
          embeddingModel: existingManifest.embedding.model,
          vectorStoreName: existingManifest.vectorStore.name,
          vectorStoreCollection: existingManifest.vectorStore.collection,
          corpusHash,
          chunkHash,
          denseTextHash,
          chunkingHash: existingManifest.chunkingHash,
          embeddingDimension: existingManifest.embedding.dimension,
        }),
        corpusHash,
        chunkHash,
        denseTextHash,
        counts: { documents: counts.documents, chunks: counts.chunks },
        builtAt: utcNow(),
      };
      writeManifest(this.db, manifest);
      return { deleted, vectorRefs };
    });
  }

  private collectOldChunkRefs(documentId: string): OldChunkRef[] {
    const rows = this.db
      .prepare("SELECT id, embedding_text FROM chunks WHERE document_id = ? ORDER BY chunk_index")
      .all(documentId) as Array<{ id: string; embedding_text: string }>;
    return rows.map((row) => ({
      chunkId: row.id,
      vectorHash: sha256Hex(row.embedding_text),
    }));
  }

  private upsertDocumentRaw(doc: Document): void {
    this.db
      .prepare(
        `INSERT INTO documents (
           id, version, source_path, source_hash, filename, title, page_count,
           parser_version, parser_fingerprint, normalizer_version, created_at, metadata_json,
           user_metadata_json
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           version = excluded.version,
           source_path = excluded.source_path,
           source_hash = excluded.source_hash,
           filename = excluded.filename,
           title = excluded.title,
           page_count = excluded.page_count,
           parser_version = excluded.parser_version,
           parser_fingerprint = excluded.parser_fingerprint,
           normalizer_version = excluded.normalizer_version,
           created_at = excluded.created_at,
           metadata_json = excluded.metadata_json,
           user_metadata_json = excluded.user_metadata_json`,
      )
      .run(
        doc.id,
        doc.version,
        doc.sourcePath,
        doc.sourceHash,
        doc.filename,
        doc.title,
        doc.pageCount,
        doc.parserVersion,
        doc.parserFingerprint,
        doc.normalizerVersion,
        doc.createdAt,
        canonicalJson(doc.metadata),
        canonicalJson(doc.userMetadata),
      );
  }

  private replacePagesRaw(documentId: string, pages: Page[]): void {
    this.db.prepare("DELETE FROM pages WHERE document_id = ?").run(documentId);
    const insert = this.db.prepare(
      "INSERT INTO pages (document_id, page_index, width, height) VALUES (?, ?, ?, ?)",
    );
    for (const page of pages) {
      insert.run(documentId, page.pageIndex, page.width, page.height);
    }
  }

  private replaceBlocksRaw(documentId: string, blocks: Block[]): void {
    this.db.prepare("DELETE FROM blocks WHERE document_id = ?").run(documentId);
    const insert = this.db.prepare(
      `INSERT INTO blocks (
         id, document_id, page_index, order_index, type, text,
         section_path, bbox, level, metadata_json
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    for (const block of blocks) {
      insert.run(
        block.id,
        documentId,
        block.pageIndex,
        block.orderIndex,
        block.type,
        block.text,
        canonicalJson(block.sectionPath),
        block.bbox === null ? null : canonicalJson(block.bbox),
        block.level,
        canonicalJson(block.metadata),
      );
    }
  }

  private replaceTablesRaw(documentId: string, tables: Table[], cells: TableCell[]): void {
    this.db.prepare("DELETE FROM table_cells WHERE document_id = ?").run(documentId);
    this.db.prepare("DELETE FROM tables WHERE document_id = ?").run(documentId);
    const insertTable = this.db.prepare(
      `INSERT INTO tables (
         id, block_id, document_id, page_index, bbox, caption, footnotes,
         n_rows, n_cols, header_rows, header_cols, html, markdown, unit, scale
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    for (const table of tables) {
      insertTable.run(
        table.id,
        table.blockId,
        documentId,
        table.pageIndex,
        table.bbox === null ? null : canonicalJson(table.bbox),
        table.caption,
        canonicalJson(table.footnotes),
        table.nRows,
        table.nCols,
        table.headerRows,
        table.headerCols,
        table.html,
        table.markdown,
        table.unit,
        table.scale,
      );
    }
    const insertCell = this.db.prepare(
      `INSERT INTO table_cells (
         id, table_id, document_id, row_index, col_index, row_span, col_span,
         text, is_header, row_header_path, col_header_path, normalized_text,
         number_value, unit, scale
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    for (const cell of cells) {
      insertCell.run(
        cell.id,
        cell.tableId,
        documentId,
        cell.rowIndex,
        cell.colIndex,
        cell.rowSpan,
        cell.colSpan,
        cell.text,
        cell.isHeader ? 1 : 0,
        canonicalJson(cell.rowHeaderPath),
        canonicalJson(cell.colHeaderPath),
        cell.normalizedText,
        cell.numberValue,
        cell.unit,
        cell.scale,
      );
    }
  }

  private replaceChunksRaw(documentId: string, chunks: Chunk[]): void {
    this.db.prepare("DELETE FROM chunks WHERE document_id = ?").run(documentId);
    const insert = this.db.prepare(
      `INSERT INTO chunks (
         id, document_id, chunk_index, text, embedding_text, page_start, page_end,
         section_path, block_ids, chunk_type, content_hash, table_id, cell_ids,
         row_index, header_path, unit, metadata_json
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    for (const chunk of chunks) {
      insert.run(
        chunk.id,
        documentId,
        chunk.chunkIndex,
        chunk.text,
        chunk.embeddingText,
        chunk.pageStart,
        chunk.pageEnd,
        canonicalJson(chunk.sectionPath),
        canonicalJson(chunk.blockIds),
        chunk.chunkType,
        chunk.contentHash,
        chunk.tableId,
        canonicalJson(chunk.cellIds),
        chunk.rowIndex,
        canonicalJson(chunk.headerPath),
        chunk.unit,
        canonicalJson(chunk.metadata),
      );
    }
  }
}
