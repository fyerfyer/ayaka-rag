import type { UserMetadata } from "../contracts/documents.js";
import type { SearchFilters } from "../contracts/retrieval.js";
import { validateUserMetadata } from "../metadata.js";

export interface ChunkFilterSql {
  clauses: string[];
  params: unknown[];
}

export interface MetadataDocumentSql {
  clauses: string[];
  params: unknown[];
}

interface MetadataSqlParam {
  path: string;
  value: string | number;
  jsonType: string;
}

function metadataSqlParam(key: string, value: string | number | boolean): MetadataSqlParam {
  const path = `$."${key}"`;
  if (typeof value === "boolean") {
    return { path, value: value ? 1 : 0, jsonType: value ? "true" : "false" };
  }
  if (typeof value === "string") {
    return { path, value, jsonType: "text" };
  }
  const serialized = JSON.stringify(value);
  const jsonType = serialized.includes(".") || /e/i.test(serialized) ? "real" : "integer";
  return { path, value, jsonType };
}

export function metadataDocumentClauses(
  metadata: UserMetadata,
  alias: string,
  label = "filters.metadata",
): MetadataDocumentSql {
  const validated = validateUserMetadata(metadata, { allowEmpty: false, label });
  const clauses: string[] = [];
  const params: unknown[] = [];
  for (const [key, value] of Object.entries(validated)) {
    const param = metadataSqlParam(key, value);
    clauses.push(
      `json_extract(${alias}.user_metadata_json, ?) = ? AND json_type(${alias}.user_metadata_json, ?) = ?`,
    );
    params.push(param.path, param.value, param.path, param.jsonType);
  }
  return { clauses, params };
}

export function buildChunkFilterSql(
  filters: SearchFilters | undefined,
  alias = "chunks",
): ChunkFilterSql {
  const clauses: string[] = [];
  const params: unknown[] = [];
  if (filters === undefined) return { clauses, params };
  if (filters.documentIds !== undefined) {
    clauses.push(`${alias}.document_id IN (SELECT value FROM json_each(?))`);
    params.push(JSON.stringify(filters.documentIds));
  }
  if (filters.pages !== undefined) {
    clauses.push(
      `EXISTS (
         SELECT 1 FROM json_each(?) AS page_filter
         WHERE CAST(page_filter.value AS INTEGER) BETWEEN ${alias}.page_start AND ${alias}.page_end
       )`,
    );
    params.push(JSON.stringify(filters.pages));
  }
  if (filters.chunkTypes !== undefined) {
    clauses.push(`${alias}.chunk_type IN (SELECT value FROM json_each(?))`);
    params.push(JSON.stringify(filters.chunkTypes));
  }
  if (filters.excludeChunkTypes !== undefined) {
    clauses.push(`${alias}.chunk_type NOT IN (SELECT value FROM json_each(?))`);
    params.push(JSON.stringify(filters.excludeChunkTypes));
  }
  if (filters.metadata !== undefined) {
    const metadataSql = metadataDocumentClauses(filters.metadata, "d");
    clauses.push(
      `EXISTS (SELECT 1 FROM documents d WHERE d.id = ${alias}.document_id AND ${metadataSql.clauses.join(" AND ")})`,
    );
    params.push(...metadataSql.params);
  }
  return { clauses, params };
}
