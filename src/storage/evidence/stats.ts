import type { UserMetadata } from "../../contracts/documents.js";
import type { SearchFilters } from "../../contracts/retrieval.js";
import type { KBCounts } from "../../contracts/status.js";
import type { IndexManifest } from "../../domain/manifest.js";
import { buildChunkFilterSql, metadataDocumentClauses } from "../chunk-filters.js";
import { computeCanonicalDigestState } from "../digest-state.js";
import { finalizeChunkHash, finalizeCorpusHash, finalizeDenseTextHash } from "../digests.js";
import { readManifest, writeManifest } from "../manifest.js";
import type { Db } from "../sqlite.js";
import { prepareCached } from "../statement-cache.js";

export function hasChunksMatchingFilters(
  db: Db,
  filters: SearchFilters,
  wrap: <T>(action: () => T) => T,
): boolean {
  const { clauses, params } = buildChunkFilterSql(filters, "chunks");
  const where = clauses.length > 0 ? ` WHERE ${clauses.join(" AND ")}` : "";
  return wrap(() => {
    const row = prepareCached(db, `SELECT 1 AS matched FROM chunks${where} LIMIT 1`).get(
      ...params,
    ) as { matched: number } | undefined;
    return row !== undefined;
  });
}

export function getDocumentIdsByMetadata(
  db: Db,
  metadata: UserMetadata,
  wrap: <T>(action: () => T) => T,
): string[] {
  const { clauses, params } = metadataDocumentClauses(metadata, "documents");
  const where = clauses.length > 0 ? ` WHERE ${clauses.join(" AND ")}` : "";
  return wrap(() => {
    const rows = prepareCached(db, `SELECT id FROM documents${where} ORDER BY id`).all(
      ...params,
    ) as Array<{ id: string }>;
    return rows.map((row) => row.id);
  });
}

export function counts(db: Db): KBCounts {
  const row = prepareCached(
    db,
    `SELECT
       (SELECT COUNT(*) FROM documents) AS documents,
       (SELECT COUNT(*) FROM pages) AS pages,
       (SELECT COUNT(*) FROM blocks) AS blocks,
       (SELECT COUNT(*) FROM tables) AS tables,
       (SELECT COUNT(*) FROM table_cells) AS table_cells,
       (SELECT COUNT(*) FROM chunks) AS chunks`,
  ).get() as {
    documents: number;
    pages: number;
    blocks: number;
    tables: number;
    table_cells: number;
    chunks: number;
  };
  return {
    documents: row.documents,
    pages: row.pages,
    blocks: row.blocks,
    tables: row.tables,
    tableCells: row.table_cells,
    chunks: row.chunks,
  };
}

export function canonicalHashes(db: Db): {
  corpusHash: string;
  chunkHash: string;
  denseTextHash: string;
} {
  const state = computeCanonicalDigestState(db);
  return {
    corpusHash: finalizeCorpusHash(state),
    chunkHash: finalizeChunkHash(state),
    denseTextHash: finalizeDenseTextHash(state),
  };
}

export function getManifest(db: Db): IndexManifest | null {
  return readManifest(db);
}

export function setManifest(db: Db, manifest: IndexManifest): void {
  writeManifest(db, manifest);
}
