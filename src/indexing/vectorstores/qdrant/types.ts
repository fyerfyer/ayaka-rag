export interface QdrantConditionLike {
  key: string;
  match?: { any?: Array<string | number> };
}

export interface QdrantFilterLike {
  must?: QdrantConditionLike[];
  must_not?: QdrantConditionLike[];
}

export interface QdrantPointLike {
  id: string;
  vector: number[];
  payload: Record<string, unknown>;
}

export interface QdrantScrollPointLike {
  id?: string | number;
  vector?: number[];
  payload?: unknown;
}

export interface QdrantScrollResultLike {
  points?: QdrantScrollPointLike[];
  next_page_offset?: unknown;
}

export interface QdrantCollectionInfoLike {
  points_count?: number | null;
  config?: {
    params?: {
      vectors?: unknown;
    };
  };
}

interface QdrantScoredPointLike {
  score?: number;
  payload?: unknown;
}

export interface QdrantQueryResultLike {
  points?: QdrantScoredPointLike[];
}

export interface QdrantClientLike {
  collectionExists(collection: string): Promise<{ exists: boolean } | boolean>;
  createCollection(
    collection: string,
    params: { vectors: { size: number; distance: "Cosine" } },
  ): Promise<unknown>;
  createPayloadIndex(
    collection: string,
    params: { wait: boolean; field_name: string; field_schema: "keyword" | "integer" },
  ): Promise<unknown>;
  getCollection(collection: string): Promise<QdrantCollectionInfoLike>;
  upsert(
    collection: string,
    params: { wait: boolean; points: QdrantPointLike[] },
  ): Promise<unknown>;
  query(
    collection: string,
    params: {
      query: number[];
      limit: number;
      filter?: QdrantFilterLike;
      with_payload: boolean | string[];
      with_vector: boolean;
    },
  ): Promise<QdrantQueryResultLike>;
  delete(collection: string, params: { wait: boolean; points: string[] }): Promise<unknown>;
  scroll(
    collection: string,
    params: {
      limit: number;
      offset?: unknown;
      with_payload: boolean | string[];
      with_vector: false;
    },
  ): Promise<QdrantScrollResultLike>;
}
