import type { VectorFilters } from "../../../adapters.js";
import { isRecord } from "./errors.js";
import type { QdrantCollectionInfoLike, QdrantConditionLike, QdrantFilterLike } from "./types.js";

interface PayloadIndexSpec {
  field: string;
  schema: "keyword" | "integer";
}

export const PAYLOAD_INDEXES: readonly PayloadIndexSpec[] = [
  { field: "document_id", schema: "keyword" },
  { field: "chunk_type", schema: "keyword" },
  { field: "pages", schema: "integer" },
];

export const SEARCH_PAYLOAD_FIELDS = ["chunk_id", "vector_hash"] as const;
export const POINT_REF_PAYLOAD_FIELDS = ["document_id", "chunk_id", "vector_hash"] as const;

export function readVectorConfig(
  info: QdrantCollectionInfoLike | null | undefined,
): { size: number; distance: string } | null {
  const vectors = info?.config?.params?.vectors;
  if (!isRecord(vectors)) return null;
  if (
    typeof vectors.size === "number" &&
    Number.isFinite(vectors.size) &&
    typeof vectors.distance === "string"
  ) {
    return { size: vectors.size, distance: vectors.distance };
  }
  const values = Object.values(vectors).filter((value): value is Record<string, unknown> =>
    isRecord(value),
  );
  if (values.length === 1) {
    const only = values[0];
    if (
      only &&
      typeof only.size === "number" &&
      Number.isFinite(only.size) &&
      typeof only.distance === "string"
    ) {
      return { size: only.size, distance: only.distance };
    }
  }
  return null;
}

export function offsetKey(offset: unknown): string {
  if (typeof offset === "string") return `s:${offset}`;
  if (typeof offset === "number") return `n:${offset}`;
  if (typeof offset === "boolean") return `b:${offset}`;
  try {
    return `j:${JSON.stringify(offset)}`;
  } catch {
    return `x:${String(offset)}`;
  }
}

export function buildFilter(filters: VectorFilters | undefined): QdrantFilterLike | undefined {
  if (!filters) return undefined;
  const must: QdrantConditionLike[] = [];
  const mustNot: QdrantConditionLike[] = [];
  if (filters.documentIds && filters.documentIds.length > 0) {
    must.push({ key: "document_id", match: { any: [...filters.documentIds] } });
  }
  if (filters.chunkTypes && filters.chunkTypes.length > 0) {
    must.push({ key: "chunk_type", match: { any: [...filters.chunkTypes] } });
  }
  if (filters.excludeChunkTypes && filters.excludeChunkTypes.length > 0) {
    mustNot.push({ key: "chunk_type", match: { any: [...filters.excludeChunkTypes] } });
  }
  if (filters.pages && filters.pages.length > 0) {
    must.push({ key: "pages", match: { any: [...filters.pages] } });
  }
  if (must.length === 0 && mustNot.length === 0) return undefined;
  const filter: QdrantFilterLike = {};
  if (must.length > 0) filter.must = must;
  if (mustNot.length > 0) filter.must_not = mustNot;
  return filter;
}
