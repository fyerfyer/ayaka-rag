import type { Table, TableCell } from "./contracts/documents.js";

export interface Page {
  documentId: string;
  pageIndex: number;
  width: number | null;
  height: number | null;
}

export interface Block {
  id: string;
  documentId: string;
  pageIndex: number;
  orderIndex: number;
  type: string;
  text: string;
  sectionPath: string[];
  bbox: number[] | null;
  level: number | null;
  metadata: Record<string, unknown>;
}

export interface ImageAsset {
  blockId: string;
  name: string;
  mimeType: string;
  data: Uint8Array;
}

export interface SourceRef {
  path: string;
  filename: string;
  mimeType?: string;
}

export interface ParserSource extends SourceRef {
  documentId: string;
  sourceHash: string;
  bytes: Uint8Array;
}

export interface ParseContext {
  cacheDir?: string;
  signal?: AbortSignal;
}

export interface ParseResult {
  title: string;
  pages: Page[];
  blocks: Block[];
  tables: Table[];
  cells: TableCell[];
  imageAssets: ImageAsset[];
  parserVersion: string;
  parserFingerprint: string;
  normalizerVersion: string;
  cacheHit?: boolean;
  metadata?: Record<string, unknown>;
}

export interface Parser {
  readonly name: string;
  /**
   * Normalizer version this parser produces in ParseResult.normalizerVersion.
   * Defaults to NORMALIZER_VERSION when omitted.
   */
  readonly normalizerVersion?: string;
  supports(source: SourceRef): boolean;
  fingerprint(source: ParserSource): Promise<string>;
  parse(source: ParserSource, ctx?: ParseContext): Promise<ParseResult>;
  close(): Promise<void>;
}

export interface CollectionSpec {
  name: string;
  dimension: number;
  distance: "cosine";
}

export interface VectorPayload {
  documentId: string;
  chunkId: string;
  vectorHash: string;
  chunkType: string;
  pages: number[];
  chunkIndex: number;
  sectionPath: string[];
  blockIds: string[];
  tableId: string | null;
  rowIndex: number | null;
  cellIds: string[];
  headerPath: string[];
  unit: string;
}

export interface VectorRecord {
  documentId: string;
  chunkId: string;
  vectorHash: string;
  vector: number[];
  payload: VectorPayload;
}

export interface VectorFilters {
  documentIds?: string[];
  pages?: number[];
  chunkTypes?: string[];
  excludeChunkTypes?: string[];
}

export interface VectorQuery {
  vector: number[];
  topK: number;
  filters?: VectorFilters;
}

export interface VectorHit {
  chunkId: string;
  vectorHash: string;
  score: number;
}

export interface VectorPointRef {
  documentId: string;
  chunkId: string;
  vectorHash: string;
}

export interface VectorStore {
  readonly name: string;
  readonly collection: string | null;
  ensureCollection(spec: CollectionSpec): Promise<void>;
  upsert(records: VectorRecord[], options?: { wait?: boolean }): Promise<void>;
  search(query: VectorQuery): Promise<VectorHit[]>;
  delete(refs: VectorPointRef[]): Promise<void>;
  count(): Promise<number>;
  listPointRefs?(): Promise<VectorPointRef[]>;
  close(): Promise<void>;
}
