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
