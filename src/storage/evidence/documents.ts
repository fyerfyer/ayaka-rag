import type { Block, Page } from "../../adapters.js";
import type { StoredDocument } from "../../domain/documents.js";
import {
  type BlockRow,
  type DocumentRow,
  mapBlockRow,
  mapDocumentRow,
  mapPageRow,
  type PageRow,
} from "../rows.js";
import { canonicalJson, type Db } from "../sqlite.js";
import { prepareCached } from "../statement-cache.js";

export function getDocument(db: Db, documentId: string): StoredDocument | null {
  const row = prepareCached(db, "SELECT * FROM documents WHERE id = ?").get(documentId) as
    | DocumentRow
    | undefined;
  return row ? mapDocumentRow(row) : null;
}

export function getDocumentByHash(db: Db, sourceHash: string): StoredDocument | null {
  const row = prepareCached(db, "SELECT * FROM documents WHERE source_hash = ?").get(sourceHash) as
    | DocumentRow
    | undefined;
  return row ? mapDocumentRow(row) : null;
}

export function getDocumentsByIds(db: Db, ids: readonly string[]): StoredDocument[] {
  if (ids.length === 0) return [];
  const rows = prepareCached(
    db,
    "SELECT * FROM documents WHERE id IN (SELECT value FROM json_each(?))",
  ).all(JSON.stringify([...ids])) as DocumentRow[];
  const byId = new Map<string, StoredDocument>();
  for (const row of rows) {
    const document = mapDocumentRow(row);
    byId.set(document.id, document);
  }
  const result: StoredDocument[] = [];
  for (const id of ids) {
    const document = byId.get(id);
    if (document !== undefined) result.push(document);
  }
  return result;
}

export function getDocumentsBySourcePaths(db: Db, paths: readonly string[]): StoredDocument[] {
  if (paths.length === 0) return [];
  const uniquePaths = [...new Set(paths)];
  const rows = prepareCached(
    db,
    `SELECT d.*
     FROM json_each(?) AS r
     JOIN documents AS d ON d.source_path = r.value
     ORDER BY r.key ASC, d.version DESC, d.created_at DESC, d.id DESC`,
  ).all(JSON.stringify(uniquePaths)) as DocumentRow[];
  return rows.map(mapDocumentRow);
}

export function getDocumentsBySourcePath(db: Db, sourcePath: string): StoredDocument[] {
  const rows = prepareCached(
    db,
    `SELECT * FROM documents
     WHERE source_path = ?
     ORDER BY version DESC, created_at DESC, id DESC`,
  ).all(sourcePath) as DocumentRow[];
  return rows.map(mapDocumentRow);
}

export function listDocuments(db: Db): StoredDocument[] {
  const rows = prepareCached(
    db,
    "SELECT * FROM documents ORDER BY source_path, id",
  ).all() as DocumentRow[];
  return rows.map(mapDocumentRow);
}

export function upsertDocumentRaw(db: Db, doc: StoredDocument): void {
  prepareCached(
    db,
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
  ).run(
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

export function replacePagesRaw(db: Db, documentId: string, pages: Page[]): void {
  prepareCached(db, "DELETE FROM pages WHERE document_id = ?").run(documentId);
  const insert = prepareCached(
    db,
    "INSERT INTO pages (document_id, page_index, width, height) VALUES (?, ?, ?, ?)",
  );
  for (const page of pages) {
    insert.run(documentId, page.pageIndex, page.width, page.height);
  }
}

export function getPages(db: Db, documentId: string): Page[] {
  const rows = prepareCached(
    db,
    "SELECT * FROM pages WHERE document_id = ? ORDER BY page_index",
  ).all(documentId) as PageRow[];
  return rows.map(mapPageRow);
}

export function replaceBlocksRaw(db: Db, documentId: string, blocks: Block[]): void {
  prepareCached(db, "DELETE FROM blocks WHERE document_id = ?").run(documentId);
  const insert = prepareCached(
    db,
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

export function getBlocks(db: Db, documentId: string): Block[] {
  const rows = prepareCached(
    db,
    "SELECT * FROM blocks WHERE document_id = ? ORDER BY page_index, order_index, id",
  ).all(documentId) as BlockRow[];
  return rows.map(mapBlockRow);
}
