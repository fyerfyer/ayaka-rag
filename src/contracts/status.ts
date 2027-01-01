import type { LanguageCode } from "./config.js";

export interface KBCounts {
  documents: number;
  pages: number;
  blocks: number;
  tables: number;
  tableCells: number;
  chunks: number;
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
  builtAt: string | null;
  counts: KBCounts;
  configuration: {
    language: LanguageCode;
    embedding: {
      model: string;
      dimension: number | null;
      normalize: boolean;
      maxInputChars: number;
      queryPrefix: string;
      documentPrefix: string;
    };
    chunkingHash: string;
    lexical: { backend: "fts5_word_bm25"; tokenizer: "porter unicode61" };
    vectorStore: { name: string; collection: string | null };
  };
  vectorStore: { count: number | null; matchesChunks: boolean | null; error: string | null };
}
