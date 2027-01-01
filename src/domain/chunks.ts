import type { ChunkType } from "../contracts/retrieval.js";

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
  chunkType: ChunkType;
  tableId?: string | null;
  tableIds: string[];
  rowIndex?: number | null;
  cellIds: string[];
  headerPath: string[];
  unit: string;
  scores: { channels: Record<string, number>; rerank?: number };
  metadata: { chunkIndex: number; truncated?: boolean; [key: string]: unknown };
}
