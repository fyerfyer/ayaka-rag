import { StorageError } from "../errors.js";
import type { Block, Chunk, Document, Page, Table, TableCell } from "../models.js";
import { parseJsonColumn } from "./sqlite.js";

export interface DocumentRow {
  id: string;
  source_path: string;
  source_hash: string;
  filename: string;
  title: string;
  page_count: number;
  parser_version: string | null;
  parser_fingerprint: string | null;
  normalizer_version: string | null;
  created_at: string;
  metadata_json: string;
}

export interface PageRow {
  document_id: string;
  page_index: number;
  width: number | null;
  height: number | null;
}

export interface BlockRow {
  id: string;
  document_id: string;
  page_index: number;
  order_index: number;
  type: string;
  text: string;
  section_path: string;
  bbox: string | null;
  level: number | null;
  metadata_json: string;
}

export interface TableRow {
  id: string;
  block_id: string;
  document_id: string;
  page_index: number;
  bbox: string | null;
  caption: string;
  footnotes: string;
  n_rows: number;
  n_cols: number;
  header_rows: number;
  header_cols: number;
  html: string;
  markdown: string;
  unit: string;
  scale: number;
}

export interface TableCellRow {
  id: string;
  table_id: string;
  document_id: string;
  row_index: number;
  col_index: number;
  row_span: number;
  col_span: number;
  text: string;
  is_header: number;
  row_header_path: string;
  col_header_path: string;
  normalized_text: string;
  number_value: number | null;
  unit: string;
  scale: number;
}

export interface ChunkRow {
  id: string;
  document_id: string;
  chunk_index: number;
  text: string;
  embedding_text: string;
  page_start: number;
  page_end: number;
  section_path: string;
  block_ids: string;
  chunk_type: string;
  content_hash: string;
  table_id: string | null;
  cell_ids: string;
  row_index: number | null;
  header_path: string;
  unit: string;
  metadata_json: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseMetadata(raw: string, label: string): Record<string, unknown> {
  const value = parseJsonColumn<unknown>(raw, label);
  if (!isRecord(value)) {
    throw new StorageError(`Invalid JSON object in ${label}`, { code: "schema_mismatch" });
  }
  return value;
}

function parseStringArray(raw: string, label: string): string[] {
  const value = parseJsonColumn<unknown>(raw, label);
  if (!Array.isArray(value) || value.some((item) => typeof item !== "string")) {
    throw new StorageError(`Invalid JSON string array in ${label}`, { code: "schema_mismatch" });
  }
  return value as string[];
}

function parseNumberArrayOrNull(raw: string | null, label: string): number[] | null {
  if (raw === null) return null;
  const value = parseJsonColumn<unknown>(raw, label);
  if (!Array.isArray(value) || value.some((item) => typeof item !== "number")) {
    throw new StorageError(`Invalid bbox JSON in ${label}`, { code: "schema_mismatch" });
  }
  return value as number[];
}

export function mapDocumentRow(row: DocumentRow): Document {
  return {
    id: row.id,
    sourcePath: row.source_path,
    sourceHash: row.source_hash,
    filename: row.filename,
    title: row.title,
    pageCount: row.page_count,
    parserVersion: row.parser_version,
    parserFingerprint: row.parser_fingerprint,
    normalizerVersion: row.normalizer_version,
    createdAt: row.created_at,
    metadata: parseMetadata(row.metadata_json, `documents.metadata_json for ${row.id}`),
  };
}

export function mapPageRow(row: PageRow): Page {
  return {
    documentId: row.document_id,
    pageIndex: row.page_index,
    width: row.width,
    height: row.height,
  };
}

export function mapBlockRow(row: BlockRow): Block {
  return {
    id: row.id,
    documentId: row.document_id,
    pageIndex: row.page_index,
    orderIndex: row.order_index,
    type: row.type,
    text: row.text,
    sectionPath: parseStringArray(row.section_path, `blocks.section_path for ${row.id}`),
    bbox: parseNumberArrayOrNull(row.bbox, `blocks.bbox for ${row.id}`),
    level: row.level,
    metadata: parseMetadata(row.metadata_json, `blocks.metadata_json for ${row.id}`),
  };
}

export function mapTableRow(row: TableRow): Table {
  return {
    id: row.id,
    blockId: row.block_id,
    documentId: row.document_id,
    pageIndex: row.page_index,
    bbox: parseNumberArrayOrNull(row.bbox, `tables.bbox for ${row.id}`),
    caption: row.caption,
    footnotes: parseStringArray(row.footnotes, `tables.footnotes for ${row.id}`),
    nRows: row.n_rows,
    nCols: row.n_cols,
    headerRows: row.header_rows,
    headerCols: row.header_cols,
    html: row.html,
    markdown: row.markdown,
    unit: row.unit,
    scale: row.scale,
  };
}

export function mapTableCellRow(row: TableCellRow): TableCell {
  return {
    id: row.id,
    tableId: row.table_id,
    documentId: row.document_id,
    rowIndex: row.row_index,
    colIndex: row.col_index,
    rowSpan: row.row_span,
    colSpan: row.col_span,
    text: row.text,
    isHeader: row.is_header !== 0,
    rowHeaderPath: parseStringArray(
      row.row_header_path,
      `table_cells.row_header_path for ${row.id}`,
    ),
    colHeaderPath: parseStringArray(
      row.col_header_path,
      `table_cells.col_header_path for ${row.id}`,
    ),
    normalizedText: row.normalized_text,
    numberValue: row.number_value,
    unit: row.unit,
    scale: row.scale,
  };
}

export function mapChunkRow(row: ChunkRow): Chunk {
  return {
    id: row.id,
    documentId: row.document_id,
    chunkIndex: row.chunk_index,
    text: row.text,
    embeddingText: row.embedding_text,
    pageStart: row.page_start,
    pageEnd: row.page_end,
    sectionPath: parseStringArray(row.section_path, `chunks.section_path for ${row.id}`),
    blockIds: parseStringArray(row.block_ids, `chunks.block_ids for ${row.id}`),
    chunkType: row.chunk_type as Chunk["chunkType"],
    contentHash: row.content_hash,
    tableId: row.table_id as Chunk["tableId"],
    cellIds: parseStringArray(
      row.cell_ids,
      `chunks.cell_ids for ${row.id}`,
    ) as unknown as Chunk["cellIds"],
    rowIndex: row.row_index as Chunk["rowIndex"],
    headerPath: parseStringArray(
      row.header_path,
      `chunks.header_path for ${row.id}`,
    ) as unknown as Chunk["headerPath"],
    unit: row.unit as Chunk["unit"],
    metadata: parseMetadata(row.metadata_json, `chunks.metadata_json for ${row.id}`),
  };
}
