import type { Block, Page } from "../adapters.js";
import type { Table, TableCell, UserMetadata } from "../contracts/documents.js";
import type { Chunk } from "../domain/chunks.js";
import type { StoredDocument } from "../domain/documents.js";
import { StorageError } from "../errors.js";
import { validateUserMetadata } from "../metadata.js";
import { parseJsonColumn } from "./sqlite.js";

export interface DocumentRow {
  id: string;
  version: number;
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
  user_metadata_json: string;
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

function parseUserMetadata(raw: string, label: string): UserMetadata {
  const value = parseJsonColumn<unknown>(raw, label);
  try {
    return validateUserMetadata(value, { allowEmpty: true, label });
  } catch (error) {
    throw new StorageError(`Invalid user metadata in ${label}`, {
      code: "schema_mismatch",
      cause: error,
    });
  }
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

const VALID_CHUNK_TYPES = new Set(["text", "table_row", "table_cell", "table_schema", "image"]);

function assertValidProjectionMetadata(metadata: Record<string, unknown>, label: string): void {
  if (!isNonEmptyString(metadata.tableId)) {
    throw new StorageError(`Invalid projection tableId in ${label}`, {
      code: "schema_mismatch",
    });
  }
  const projection = metadata.projection;
  if (projection === "table_schema") {
    if (metadata.rowIndex !== undefined && metadata.rowIndex !== null) {
      throw new StorageError(`Invalid projection rowIndex in ${label}`, {
        code: "schema_mismatch",
      });
    }
  } else if (
    typeof metadata.rowIndex !== "number" ||
    !Number.isInteger(metadata.rowIndex) ||
    metadata.rowIndex < 0
  ) {
    throw new StorageError(`Invalid projection rowIndex in ${label}`, {
      code: "schema_mismatch",
    });
  }
  if (projection === "table_cell") {
    if (
      typeof metadata.colIndex !== "number" ||
      !Number.isInteger(metadata.colIndex) ||
      metadata.colIndex < 0
    ) {
      throw new StorageError(`Invalid projection colIndex in ${label}`, {
        code: "schema_mismatch",
      });
    }
  } else if (metadata.colIndex !== undefined) {
    throw new StorageError(`Invalid projection colIndex in ${label}`, {
      code: "schema_mismatch",
    });
  }
  if (metadata.truncated !== undefined && typeof metadata.truncated !== "boolean") {
    throw new StorageError(`Invalid projection truncated flag in ${label}`, {
      code: "schema_mismatch",
    });
  }
}

function validateChunkMetadata(metadata: Record<string, unknown>, label: string): void {
  if (metadata.media !== undefined) {
    const media = metadata.media;
    if (!Array.isArray(media) || media.length === 0) {
      throw new StorageError(`Invalid media metadata in ${label}`, { code: "schema_mismatch" });
    }
    for (const entry of media) {
      if (
        !isRecord(entry) ||
        !isNonEmptyString(entry.figureId) ||
        !isNonEmptyString(entry.blockId) ||
        typeof entry.page !== "number" ||
        !Number.isInteger(entry.page) ||
        entry.page < 1 ||
        entry.kind !== "image" ||
        (entry.assetName !== undefined && typeof entry.assetName !== "string") ||
        (entry.mimeType !== undefined && typeof entry.mimeType !== "string")
      ) {
        throw new StorageError(`Invalid media metadata in ${label}`, { code: "schema_mismatch" });
      }
    }
  }
  if (metadata.linkedFigureIds !== undefined) {
    const linked = metadata.linkedFigureIds;
    if (!Array.isArray(linked) || linked.some((item) => !isNonEmptyString(item))) {
      throw new StorageError(`Invalid linkedFigureIds metadata in ${label}`, {
        code: "schema_mismatch",
      });
    }
  }
  if (metadata.projection !== undefined) {
    const projection = metadata.projection;
    if (
      projection !== "table_schema" &&
      projection !== "table_row" &&
      projection !== "table_cell"
    ) {
      throw new StorageError(`Invalid projection metadata in ${label}`, {
        code: "schema_mismatch",
      });
    }
    assertValidProjectionMetadata(metadata, label);
  }
  if (
    metadata.binding !== undefined &&
    metadata.binding !== "inline_neighbor" &&
    metadata.binding !== "fallback_image"
  ) {
    throw new StorageError(`Invalid binding metadata in ${label}`, {
      code: "schema_mismatch",
    });
  }
  if (metadata.truncatedBinding !== undefined && typeof metadata.truncatedBinding !== "boolean") {
    throw new StorageError(`Invalid truncatedBinding metadata in ${label}`, {
      code: "schema_mismatch",
    });
  }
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

export function mapDocumentRow(row: DocumentRow): StoredDocument {
  if (typeof row.version !== "number" || !Number.isInteger(row.version) || row.version < 1) {
    throw new StorageError(`Invalid document version in documents for ${row.id}`, {
      code: "schema_mismatch",
    });
  }
  return {
    id: row.id,
    version: row.version,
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
    userMetadata: parseUserMetadata(
      row.user_metadata_json,
      `documents.user_metadata_json for ${row.id}`,
    ),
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
  if (!VALID_CHUNK_TYPES.has(row.chunk_type)) {
    throw new StorageError(`Invalid chunk_type in chunks for ${row.id}`, {
      code: "schema_mismatch",
    });
  }
  const metadata = parseMetadata(row.metadata_json, `chunks.metadata_json for ${row.id}`);
  validateChunkMetadata(metadata, `chunks.metadata_json for ${row.id}`);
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
    tableId: row.table_id,
    cellIds: parseStringArray(row.cell_ids, `chunks.cell_ids for ${row.id}`),
    rowIndex: row.row_index,
    headerPath: parseStringArray(row.header_path, `chunks.header_path for ${row.id}`),
    unit: row.unit,
    metadata,
  };
}
