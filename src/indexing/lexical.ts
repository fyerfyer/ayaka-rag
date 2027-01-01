import type { SearchFilters } from "../contracts/retrieval.js";
import { StorageError } from "../errors.js";
import { errorMessage } from "../logging.js";
import { buildChunkFilterSql } from "../storage/chunk-filters.js";
import { canonicalChunkHash } from "../storage/digest-state.js";
import {
  LEXICAL_BACKEND,
  LEXICAL_BM25_B,
  LEXICAL_BM25_K1,
  LEXICAL_TABLE_NAME,
  LEXICAL_TOKENIZER,
} from "../storage/lexical-projection.js";
import { type Db, rebuildLexicalProjectionRows, withTransaction } from "../storage/sqlite.js";
import { prepareCached } from "../storage/statement-cache.js";
import { prepareLexicalPhrase, prepareLexicalQuery } from "../text/lexical-tokens.js";

interface LexicalHit {
  chunkId: string;
  score: number;
}

interface ProjectionMetaRow {
  table_name: string;
  backend: string;
  tokenizer: string;
  k1: number;
  b: number;
  chunk_hash: string;
  row_count: number;
}

interface SearchOptions {
  allowedIds?: ReadonlySet<string> | null;
  chunkType?: string;
  offset?: number;
  filters?: SearchFilters;
}

const BM25_WEIGHTS = "1.0, 1.0, 1.0, 1.0, 0.25";

export function rebuildLexicalProjection(db: Db): number {
  return withTransaction(db, () => rebuildLexicalProjectionRows(db));
}

export class LexicalIndex {
  private readonly db: Db;
  private readonly stopwords: ReadonlySet<string> | undefined;

  constructor(db: Db, options?: { stopwords?: ReadonlySet<string> }) {
    this.db = db;
    this.stopwords = options?.stopwords;
  }

  ensureProjection(options?: { rebuild?: boolean }): number {
    if (options?.rebuild || this.projectionIssue() !== null) {
      return this.rebuild();
    }
    try {
      const row = prepareCached(this.db, "SELECT COUNT(*) AS count FROM chunks").get() as {
        count: number;
      };
      return row.count;
    } catch (error) {
      if (error instanceof StorageError) throw error;
      throw new StorageError(`Failed to count chunks: ${errorMessage(error)}`, {
        code: "sqlite_error",
        cause: error,
      });
    }
  }

  projectionIssue(options?: { chunkHash?: string }): string | null {
    try {
      const db = this.db;
      const table = prepareCached(
        db,
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?",
      ).get(LEXICAL_TABLE_NAME) as { name: string } | undefined;
      if (table === undefined) {
        return `lexical projection table ${LEXICAL_TABLE_NAME} is missing`;
      }
      const meta = prepareCached(
        db,
        `SELECT table_name, backend, tokenizer, k1, b, chunk_hash, row_count
         FROM lexical_projection_meta WHERE table_name = ?`,
      ).get(LEXICAL_TABLE_NAME) as ProjectionMetaRow | undefined;
      if (meta === undefined) {
        return "lexical projection metadata is missing";
      }
      if (meta.backend !== LEXICAL_BACKEND) {
        return `lexical projection backend ${meta.backend} does not match ${LEXICAL_BACKEND}`;
      }
      if (meta.tokenizer !== LEXICAL_TOKENIZER) {
        return `lexical projection tokenizer ${meta.tokenizer} does not match ${LEXICAL_TOKENIZER}`;
      }
      if (Math.abs(meta.k1 - LEXICAL_BM25_K1) > 1e-9) {
        return `lexical projection k1 ${meta.k1} does not match ${LEXICAL_BM25_K1}`;
      }
      if (Math.abs(meta.b - LEXICAL_BM25_B) > 1e-9) {
        return `lexical projection b ${meta.b} does not match ${LEXICAL_BM25_B}`;
      }
      const ftsCount = (
        prepareCached(db, `SELECT COUNT(*) AS count FROM ${LEXICAL_TABLE_NAME}`).get() as {
          count: number;
        }
      ).count;
      const chunkCount = (
        prepareCached(db, "SELECT COUNT(*) AS count FROM chunks").get() as { count: number }
      ).count;
      if (ftsCount !== chunkCount) {
        return `lexical projection has ${ftsCount} rows but chunks has ${chunkCount}`;
      }
      if (meta.row_count !== ftsCount) {
        return `lexical projection metadata row_count ${meta.row_count} does not match ${ftsCount} rows`;
      }
      const mappingCount = (
        prepareCached(db, "SELECT COUNT(*) AS count FROM lexical_projection_rowids").get() as {
          count: number;
        }
      ).count;
      if (mappingCount !== chunkCount) {
        return `lexical projection rowid mapping has ${mappingCount} rows but chunks has ${chunkCount}`;
      }
      const matchedRows = (
        prepareCached(
          db,
          `SELECT COUNT(*) AS count
           FROM lexical_projection_rowids AS r
           JOIN ${LEXICAL_TABLE_NAME} AS f
             ON f.rowid = r.rowid AND f.chunk_id = r.chunk_id`,
        ).get() as { count: number }
      ).count;
      if (matchedRows !== mappingCount) {
        return `lexical projection rowid mapping does not match ${LEXICAL_TABLE_NAME} rows`;
      }
      const expectedHash = options?.chunkHash ?? canonicalChunkHash(db);
      if (meta.chunk_hash !== expectedHash) {
        return `lexical projection chunk hash ${meta.chunk_hash} does not match expected ${expectedHash}`;
      }
      return null;
    } catch (error) {
      if (error instanceof StorageError) throw error;
      throw new StorageError(`Failed to inspect lexical projection: ${errorMessage(error)}`, {
        code: "sqlite_error",
        cause: error,
      });
    }
  }

  rebuild(): number {
    return rebuildLexicalProjection(this.db);
  }

  search(query: string, topK: number, options?: SearchOptions): LexicalHit[] {
    const offset = options?.offset ?? 0;
    if (!Number.isFinite(topK) || !Number.isFinite(offset)) return [];
    const take = Math.trunc(topK);
    const skip = Math.trunc(offset);
    if (take <= 0 || skip < 0) return [];

    const allowedIds = options?.allowedIds ?? null;
    if (allowedIds !== null && allowedIds.size === 0) return [];

    const terms = prepareLexicalQuery(query, { stopwords: this.stopwords });
    if (terms.length === 0) return [];

    const matchExpression = terms.map((term) => `"${term.replace(/"/g, '""')}"`).join(" OR ");
    return this.runMatch(matchExpression, take, skip, {
      allowedIds,
      chunkType: options?.chunkType,
      filters: options?.filters,
    });
  }

  searchPhrase(phrase: string, topK: number, options?: SearchOptions): LexicalHit[] {
    if (!Number.isFinite(topK)) return [];
    const take = Math.trunc(topK);
    if (take <= 0) return [];

    const allowedIds = options?.allowedIds ?? null;
    if (allowedIds !== null && allowedIds.size === 0) return [];

    const tokens = prepareLexicalPhrase(phrase).filter((token) => token.length > 0);
    if (tokens.length === 0) return [];

    const matchExpression = `{text section_path} : "${tokens.join(" ").replace(/"/g, '""')}"`;
    return this.runMatch(matchExpression, take, 0, {
      allowedIds,
      filters: options?.filters,
    });
  }

  private runMatch(
    matchExpression: string,
    take: number,
    skip: number,
    options: {
      allowedIds: ReadonlySet<string> | null;
      chunkType?: string;
      filters?: SearchFilters;
    },
  ): LexicalHit[] {
    const params: unknown[] = [matchExpression];
    let sql = `SELECT ${LEXICAL_TABLE_NAME}.chunk_id AS chunk_id,
                      -bm25(${LEXICAL_TABLE_NAME}, ${BM25_WEIGHTS}) AS score
               FROM ${LEXICAL_TABLE_NAME}
               JOIN chunks ON chunks.id = ${LEXICAL_TABLE_NAME}.chunk_id
               WHERE ${LEXICAL_TABLE_NAME} MATCH ?`;
    if (options.chunkType !== undefined) {
      sql += " AND chunks.chunk_type = ?";
      params.push(options.chunkType);
    }
    if (options.allowedIds !== null) {
      sql += " AND chunks.id IN (SELECT value FROM json_each(?))";
      params.push(JSON.stringify([...options.allowedIds]));
    }
    const filterSql = buildChunkFilterSql(options.filters, "chunks");
    if (filterSql.clauses.length > 0) {
      sql += ` AND ${filterSql.clauses.join(" AND ")}`;
      params.push(...filterSql.params);
    }
    const limit = Math.max((skip + take) * 8, 200);
    sql += ` ORDER BY bm25(${LEXICAL_TABLE_NAME}, ${BM25_WEIGHTS}), chunks.id LIMIT ?`;
    params.push(limit);

    try {
      const rows = prepareCached(this.db, sql).all(...params) as Array<{
        chunk_id: string;
        score: number;
      }>;
      return rows.slice(skip, skip + take).map((row) => ({
        chunkId: row.chunk_id,
        score: row.score,
      }));
    } catch (error) {
      if (error instanceof StorageError) throw error;
      throw new StorageError(`Lexical search failed: ${errorMessage(error)}`, {
        code: "sqlite_error",
        cause: error,
      });
    }
  }
}
