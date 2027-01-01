import type { SearchFilters } from "../contracts/retrieval.js";
import type { Chunk } from "../domain/chunks.js";

type FilterableChunk = Pick<Chunk, "documentId" | "chunkType" | "pageStart" | "pageEnd">;

export function matchesChunkFilters(
  chunk: FilterableChunk,
  filters: SearchFilters | undefined,
  metadataDocumentIds?: ReadonlySet<string>,
): boolean {
  if (filters === undefined) return true;
  if (filters.documentIds !== undefined && !filters.documentIds.includes(chunk.documentId)) {
    return false;
  }
  if (filters.chunkTypes !== undefined && !filters.chunkTypes.includes(chunk.chunkType)) {
    return false;
  }
  if (filters.excludeChunkTypes?.includes(chunk.chunkType)) {
    return false;
  }
  if (filters.pages !== undefined) {
    const matched = filters.pages.some((page) => page >= chunk.pageStart && page <= chunk.pageEnd);
    if (!matched) return false;
  }
  if (filters.metadata !== undefined) {
    if (metadataDocumentIds === undefined || !metadataDocumentIds.has(chunk.documentId)) {
      return false;
    }
  }
  return true;
}
