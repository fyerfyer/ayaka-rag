import { createHash } from "node:crypto";

export const CONTRACT_VERSION = "4" as const;
export const NORMALIZER_VERSION = "6";

export type MetadataValue = string | number | boolean;
export type UserMetadata = Record<string, MetadataValue>;

export interface Document {
  id: string;
  version: number;
  sourcePath: string;
  sourceHash: string;
  filename: string;
  title: string;
  pageCount: number;
  parserVersion: string | null;
  parserFingerprint: string | null;
  normalizerVersion: string | null;
  createdAt: string;
  metadata: Record<string, unknown>;
  userMetadata: UserMetadata;
}

export type SubmitDocumentInput =
  | string
  | { path: string; metadata?: UserMetadata }
  | { data: Uint8Array; filename: string; mimeType?: string; metadata?: UserMetadata };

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

export interface Table {
  id: string;
  blockId: string;
  documentId: string;
  pageIndex: number;
  bbox: number[] | null;
  caption: string;
  footnotes: string[];
  nRows: number;
  nCols: number;
  headerRows: number;
  headerCols: number;
  html: string;
  markdown: string;
  unit: string;
  scale: number;
}

export interface TableCell {
  id: string;
  tableId: string;
  documentId: string;
  rowIndex: number;
  colIndex: number;
  rowSpan: number;
  colSpan: number;
  text: string;
  isHeader: boolean;
  rowHeaderPath: string[];
  colHeaderPath: string[];
  normalizedText: string;
  numberValue: number | null;
  unit: string;
  scale: number;
}

export interface ImageAsset {
  blockId: string;
  name: string;
  mimeType: string;
  data: Uint8Array;
}

export type ChunkType = "text" | "table_row" | "table_cell" | "table_schema" | "image";

export interface Chunk {
  id: string;
  documentId: string;
  chunkIndex: number;
  text: string;
  embeddingText: string;
  pageStart: number;
  pageEnd: number;
  sectionPath: string[];
  blockIds: string[];
  chunkType: ChunkType;
  contentHash: string;
  tableId: string | null;
  cellIds: string[];
  rowIndex: number | null;
  headerPath: string[];
  unit: string;
  metadata: Record<string, unknown>;
}

export interface RetrievedChunk {
  rank: number;
  chunkId: string;
  score: number;
  documentId: string;
  pages: number[];
  blockIds: string[];
  text: string;
  sectionPath: string[];
  chunkType: string;
  tableId?: string | null;
  tableIds: string[];
  rowIndex?: number | null;
  cellIds: string[];
  headerPath: string[];
  unit: string;
  scores: { channels: Record<string, number>; rerank?: number };
  metadata: { chunkIndex: number; truncated?: boolean; [key: string]: unknown };
}

export interface CitationSource {
  uri?: string;
  filename?: string;
  contentHash?: string;
  parserVersion?: string;
  version?: number;
}

export interface CitationLocator {
  pages: number[];
  sectionPath: string[];
  blockIds: string[];
  tableId?: string;
  rowIndex?: number;
  cellIds?: string[];
}

export interface MediaReference {
  figureId: string;
  blockId: string;
  page: number;
  kind: "image";
  assetName?: string;
  mimeType?: string;
}

export interface EvidenceRelation {
  kind: "neighbor_chunk" | "neighbor_table_row";
  anchorChunkId: string;
  anchorRank: number;
}

export interface Citation {
  id: string;
  documentId: string;
  chunkId: string;
  title: string;
  source: CitationSource;
  locator: CitationLocator;
  media?: MediaReference[];
}

export interface EvidenceScores {
  fused?: number;
  rerank?: number;
  channels?: Record<string, number>;
}

export interface EvidenceItem {
  citation: Citation;
  content: string;
  chunkType: string;
  rank: number;
  scores?: EvidenceScores;
  relation?: EvidenceRelation;
  truncated?: boolean;
}

export interface MediaAsset {
  documentId: string;
  name: string;
  mimeType: string;
  data: Uint8Array;
}

export interface DeleteDocumentsTargets {
  documentIds?: string[];
  paths?: string[];
}

export interface DeleteDocumentsResult {
  deleted: Array<{ documentId: string; sourcePath: string; version: number }>;
  missing: Array<{ kind: "documentId" | "path"; value: string }>;
}

export interface IndexRepairReport {
  expectedPoints: number;
  existingPoints: number;
  orphanPointsDeleted: number;
  missingPointsReembedded: number;
}

export interface SearchResult {
  contractVersion: typeof CONTRACT_VERSION;
  query: string;
  indexVersion: string;
  hits: EvidenceItem[];
  context: EvidenceItem[];
}

export type SearchTraceStage =
  | "index_check"
  | "embed"
  | "lexical"
  | "dense"
  | "fusion"
  | "rerank"
  | "context";

export interface SearchTraceEvent {
  stage: SearchTraceStage;
  durationMs: number;
  status: "ok" | "skipped" | "error";
  code?: string;
  retries?: number;
  candidates?: number;
}

export interface SearchFilters {
  documentIds?: string[];
  pages?: number[];
  chunkTypes?: ChunkType[];
  excludeChunkTypes?: ChunkType[];
  metadata?: UserMetadata;
}

export interface SearchOptions {
  topK?: number;
  maxContextChars?: number;
  filters?: SearchFilters;
  rerank?: boolean;
  onTrace?: (event: SearchTraceEvent) => void;
  signal?: AbortSignal;
}

export interface AddDocumentsOptions {
  force?: boolean;
  progress?: (event: IngestEvent) => void;
  signal?: AbortSignal;
}

type JobProgressStage = "queued" | IngestStage | "completed" | "failed" | "cancelled";

export interface JobProgress {
  stage: JobProgressStage;
  completed: number;
  total: number;
  percent: number;
  currentPath?: string;
  stageCompleted?: number;
  stageTotal?: number;
}

export type JobState = "waiting" | "delayed" | "active" | "completed" | "failed" | "unknown";

export interface JobSnapshot {
  id: string;
  state: JobState;
  attemptsMade: number;
  maxAttempts: number;
  progress: JobProgress | null;
  result: IngestReport | null;
  failedReason: string | null;
  cancelled: boolean;
}

export type JobCancelOutcome = "removed" | "requested" | "already_finished";
export type JobRetryOutcome = "requeued" | "not_failed";

export interface SubmitDocumentsOptions {
  force?: boolean;
}

export interface WaitForJobOptions {
  timeoutMs?: number;
  onProgress?: (progress: JobProgress) => void;
}

export type IngestStage =
  | "discover"
  | "parse"
  | "normalize"
  | "chunk"
  | "embed"
  | "upsert"
  | "commit";

export interface IngestErrorInfo {
  stage: IngestStage;
  code: string;
  message: string;
  retryable: boolean;
}

export interface IngestItemReport {
  path: string;
  status: "ingested" | "skipped" | "failed";
  documentId?: string;
  filename?: string;
  sourceHash?: string;
  pageCount?: number;
  blockCount?: number;
  chunkCount?: number;
  parserVersion?: string | null;
  cacheHit?: boolean;
  reason?: "already_ingested" | "no_chunks";
  error?: IngestErrorInfo;
}

export interface IngestReport {
  total: number;
  ingested: number;
  skipped: number;
  failed: number;
  items: IngestItemReport[];
  indexVersion: string | null;
}

export type IngestEvent =
  | { type: "discover"; total: number }
  | { type: "file"; path: string; status: "started"; stage: IngestStage }
  | { type: "progress"; path: string; stage: IngestStage; completed: number; total: number }
  | {
      type: "file";
      path: string;
      status: "done" | "skipped" | "failed";
      documentId?: string;
      error?: IngestErrorInfo;
    };

export interface KBCounts {
  documents: number;
  pages: number;
  blocks: number;
  tables: number;
  tableCells: number;
  chunks: number;
}

export interface IndexProjectionInfo {
  version: string;
  table: {
    strategy: "schema_row_cell";
    schemaMaxChars: number;
    rowMaxChars: number;
    cellMaxChars: number;
    maxRowsPerTable: number;
    maxCellsPerTable: number;
  };
  multimodal: {
    strategy: "inline_neighbor";
    fallbackChunkType: "image";
    maxBoundImagesPerChunk: number;
    maxBindingChars: number;
  };
}

export interface IndexManifest {
  manifestVersion: 1;
  indexVersion: string;
  corpusHash: string;
  chunkHash: string;
  denseTextHash: string;
  chunking: { strategy: "section_max"; maxChars: 1800; maxEmbeddingChars: 12000 };
  chunkingHash: string;
  embedding: {
    model: string;
    normalize: boolean;
    dimension: number;
    maxInputChars?: number;
    queryPrefix?: string;
    documentPrefix?: string;
  };
  vectorStore: { name: string; collection: string | null };
  lexical: { backend: "fts5_word_bm25"; tokenizer: "porter unicode61"; k1: 1.2; b: 0.75 };
  counts: { documents: number; chunks: number };
  projections?: IndexProjectionInfo;
  builtAt: string;
}

export type KBStatusIssueCode =
  | "manifest_missing"
  | "no_chunks"
  | "index_stale"
  | "projection_missing"
  | "vector_count_mismatch"
  | "vector_store_unavailable";

export interface KBStatusIssue {
  code: KBStatusIssueCode;
  message: string;
}

export interface KBStatus {
  state: "empty" | "ready" | "not_ready";
  issues: KBStatusIssue[];
  dataDir: string;
  indexVersion: string | null;
  counts: KBCounts;
  configuration: {
    language: "en" | "zh";
    embedding: { model: string };
    chunkingHash: string;
    lexical: { backend: "fts5_word_bm25"; tokenizer: "porter unicode61" };
    vectorStore: { name: string; collection: string | null };
  };
  vectorStore: { count: number | null; matchesChunks: boolean | null; error: string | null };
  manifest: IndexManifest | null;
}

export function utcNow(): string {
  return new Date().toISOString().replace(/\.\d{3}Z$/, "Z");
}

export function sha256Hex(value: string | Uint8Array): string {
  return createHash("sha256").update(value).digest("hex");
}

export function stableHash(...parts: unknown[]): string {
  return stableHashWithLength(16, ...parts);
}

export function stableHashWithLength(length: number, ...parts: unknown[]): string {
  const hash = createHash("sha256");
  for (const part of parts) {
    hash.update(String(part), "utf8");
    hash.update(Buffer.from([0]));
  }
  return hash.digest("hex").slice(0, length);
}

export function makeDocumentId(sourceHash: string): string {
  return `doc-${sourceHash.slice(0, 16)}`;
}

function documentSuffix(documentId: string): string {
  return documentId.replace(/^doc-/, "").slice(0, 8);
}

export function makeBlockId(documentId: string, pageIndex: number, orderIndex: number): string {
  const suffix = documentSuffix(documentId);
  return `b-${suffix}-${String(pageIndex).padStart(4, "0")}-${String(orderIndex).padStart(4, "0")}`;
}

export function makeTableId(documentId: string, pageIndex: number, orderIndex: number): string {
  const suffix = documentSuffix(documentId);
  return `t-${suffix}-${String(pageIndex).padStart(4, "0")}-${String(orderIndex).padStart(4, "0")}`;
}

export function makeFigureId(documentId: string, pageIndex: number, orderIndex: number): string {
  const suffix = documentSuffix(documentId);
  return `fig-${suffix}-${String(pageIndex).padStart(4, "0")}-${String(orderIndex).padStart(4, "0")}`;
}

export function makeTableCellId(tableId: string, rowIndex: number, colIndex: number): string {
  return `${tableId}-r${String(rowIndex).padStart(4, "0")}c${String(colIndex).padStart(4, "0")}`;
}

export function makeChunkId(documentId: string, chunkIndex: number): string {
  const suffix = documentSuffix(documentId);
  return `c-${suffix}-${String(chunkIndex).padStart(5, "0")}`;
}

export function makeChunkContentHash(text: string): string {
  return sha256Hex(text);
}

export function normalizeTextKey(text: string): string {
  return text.trim().toLowerCase().replace(/\s+/g, " ");
}
