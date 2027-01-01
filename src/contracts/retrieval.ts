import type { UserMetadata } from "./documents.js";
import type { CONTRACT_VERSION } from "./version.js";

export type ChunkType = "text" | "table_row" | "table_cell" | "table_schema" | "image";

export interface CitationSource {
  uri: string;
  filename: string;
  contentHash: string;
  parserVersion?: string;
  version: number;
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
  channels: Record<string, number>;
}

export interface EvidenceItem {
  citation: Citation;
  content: string;
  chunkType: ChunkType;
  rank: number;
  scores: EvidenceScores;
  relation?: EvidenceRelation;
  truncated?: boolean;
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
  onTrace?: (event: SearchTraceEvent) => void | Promise<void>;
  signal?: AbortSignal;
}
