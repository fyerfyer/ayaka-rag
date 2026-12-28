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
  upsert(records: VectorRecord[]): Promise<void>;
  search(query: VectorQuery): Promise<VectorHit[]>;
  delete(refs: VectorPointRef[]): Promise<void>;
  count(): Promise<number>;
  listPointRefs?(): Promise<VectorPointRef[]>;
  close(): Promise<void>;
}
