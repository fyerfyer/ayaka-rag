import type { Chunk } from "../../domain/chunks.js";
import { sha256Hex } from "../../domain/ids.js";
import { type ChunkRow, mapChunkRow } from "../rows.js";
import { canonicalJson, type Db } from "../sqlite.js";
import { prepareCached } from "../statement-cache.js";
import type { AdjacentChunkRequest, TableRowChunkRequest } from "./types.js";

export function replaceChunksRaw(db: Db, documentId: string, chunks: Chunk[]): void {
  prepareCached(db, "DELETE FROM chunks WHERE document_id = ?").run(documentId);
  const insert = prepareCached(
    db,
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

export function getChunks(db: Db, documentId?: string): Chunk[] {
  const rows =
    documentId === undefined
      ? (prepareCached(
          db,
          "SELECT * FROM chunks ORDER BY document_id, chunk_index",
        ).all() as ChunkRow[])
      : (prepareCached(db, "SELECT * FROM chunks WHERE document_id = ? ORDER BY chunk_index").all(
          documentId,
        ) as ChunkRow[]);
  return rows.map(mapChunkRow);
}

export function getChunk(db: Db, chunkId: string): Chunk | null {
  const row = prepareCached(db, "SELECT * FROM chunks WHERE id = ?").get(chunkId) as
    | ChunkRow
    | undefined;
  return row ? mapChunkRow(row) : null;
}

export function getChunksByIds(db: Db, ids: readonly string[]): Chunk[] {
  if (ids.length === 0) return [];
  const rows = prepareCached(
    db,
    "SELECT * FROM chunks WHERE id IN (SELECT value FROM json_each(?))",
  ).all(JSON.stringify([...ids])) as ChunkRow[];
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
}

export function getChunkRefsForDocuments(
  db: Db,
  documentIds: readonly string[],
): Array<{ documentId: string; chunkId: string; vectorHash: string }> {
  if (documentIds.length === 0) return [];
  const rows = prepareCached(
    db,
    `SELECT c.document_id AS document_id,
            c.id AS chunk_id,
            c.embedding_text AS embedding_text
     FROM json_each(?) AS r
     JOIN chunks AS c ON c.document_id = r.value
     ORDER BY r.key ASC, c.chunk_index ASC`,
  ).all(JSON.stringify([...documentIds])) as Array<{
    document_id: string;
    chunk_id: string;
    embedding_text: string;
  }>;
  return rows.map((row) => ({
    documentId: row.document_id,
    chunkId: row.chunk_id,
    vectorHash: sha256Hex(row.embedding_text),
  }));
}

export function getAdjacentChunks(
  db: Db,
  documentId: string,
  chunkIndex: number,
  window = 1,
): Chunk[] {
  const row = prepareCached(
    db,
    `SELECT * FROM chunks
     WHERE document_id = ?
       AND chunk_index BETWEEN ? AND ?
       AND chunk_index != ?
     ORDER BY ABS(chunk_index - ?) ASC, chunk_index ASC, id ASC`,
  ).all(documentId, chunkIndex - window, chunkIndex + window, chunkIndex, chunkIndex) as ChunkRow[];
  return row.map(mapChunkRow);
}

export function getAdjacentChunksBatch(
  db: Db,
  requests: readonly AdjacentChunkRequest[],
): Chunk[][] {
  if (requests.length === 0) return [];
  const requestsJson = JSON.stringify(
    requests.map((request) => ({
      documentId: request.documentId,
      chunkIndex: request.chunkIndex,
      window: request.window,
    })),
  );
  const rows = prepareCached(
    db,
    `SELECT r.key AS request_index, c.*
     FROM json_each(?) AS r
     JOIN chunks AS c
       ON c.document_id = json_extract(r.value, '$.documentId')
      AND c.chunk_index BETWEEN json_extract(r.value, '$.chunkIndex') - json_extract(r.value, '$.window')
                            AND json_extract(r.value, '$.chunkIndex') + json_extract(r.value, '$.window')
      AND c.chunk_index != json_extract(r.value, '$.chunkIndex')
     ORDER BY r.key ASC,
              ABS(c.chunk_index - json_extract(r.value, '$.chunkIndex')) ASC,
              c.chunk_index ASC,
              c.id ASC`,
  ).all(requestsJson) as Array<ChunkRow & { request_index: number }>;
  const result: Chunk[][] = requests.map(() => []);
  for (const row of rows) {
    const bucket = result[row.request_index];
    if (bucket === undefined) continue;
    bucket.push(mapChunkRow(row));
  }
  return result;
}

export function getTableRowChunks(db: Db, tableId: string, rowIndex: number, window = 1): Chunk[] {
  const rows = prepareCached(
    db,
    `SELECT * FROM chunks
     WHERE chunk_type = 'table_row'
       AND table_id = ?
       AND row_index IS NOT NULL
       AND row_index BETWEEN ? AND ?
       AND row_index != ?
     ORDER BY ABS(row_index - ?) ASC, row_index ASC, id ASC`,
  ).all(tableId, rowIndex - window, rowIndex + window, rowIndex, rowIndex) as ChunkRow[];
  return rows.map(mapChunkRow);
}

export function getTableRowChunksBatch(
  db: Db,
  requests: readonly TableRowChunkRequest[],
): Chunk[][] {
  if (requests.length === 0) return [];
  const requestsJson = JSON.stringify(
    requests.map((request) => ({
      tableId: request.tableId,
      rowIndex: request.rowIndex,
      window: request.window,
    })),
  );
  const rows = prepareCached(
    db,
    `SELECT r.key AS request_index, c.*
     FROM json_each(?) AS r
     JOIN chunks AS c
       ON c.table_id = json_extract(r.value, '$.tableId')
      AND c.chunk_type = 'table_row'
      AND c.row_index IS NOT NULL
      AND c.row_index BETWEEN json_extract(r.value, '$.rowIndex') - json_extract(r.value, '$.window')
                          AND json_extract(r.value, '$.rowIndex') + json_extract(r.value, '$.window')
      AND c.row_index != json_extract(r.value, '$.rowIndex')
     ORDER BY r.key ASC,
              ABS(c.row_index - json_extract(r.value, '$.rowIndex')) ASC,
              c.row_index ASC,
              c.id ASC`,
  ).all(requestsJson) as Array<ChunkRow & { request_index: number }>;
  const result: Chunk[][] = requests.map(() => []);
  for (const row of rows) {
    const bucket = result[row.request_index];
    if (bucket === undefined) continue;
    bucket.push(mapChunkRow(row));
  }
  return result;
}
