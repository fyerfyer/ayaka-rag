import { StorageError } from "../errors.js";
import {
  addDigestContribution,
  computeDocumentDigestContribution,
  type DigestChunkInput,
  type DigestState,
  type DocumentDigestContribution,
  emptyDigestState,
  finalizeChunkHash,
} from "./digests.js";
import type { Db } from "./sqlite.js";
import { prepareCached } from "./statement-cache.js";

interface ProjectionStateRow {
  corpus_sum: string;
  chunk_sum: string;
  dense_sum: string;
  document_count: number;
  chunk_count: number;
}

interface DocumentDigestRow {
  document_id: string;
  corpus_digest: string;
  chunk_digest: string;
  dense_digest: string;
  chunk_count: number;
}

interface CanonicalDocumentChunkRow {
  document_id: string;
  source_hash: string;
  chunk_id: string | null;
  content_hash: string | null;
  embedding_text: string | null;
}

const HEX_64 = /^[0-9a-f]{64}$/;

function isHex64(value: unknown): value is string {
  return typeof value === "string" && HEX_64.test(value);
}

function isNonNegativeInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0;
}

export function readProjectionDigestState(db: Db): DigestState {
  const row = prepareCached(
    db,
    `SELECT corpus_sum, chunk_sum, dense_sum, document_count, chunk_count
     FROM projection_state WHERE id = 1`,
  ).get() as ProjectionStateRow | undefined;
  if (row === undefined) {
    throw new StorageError("Projection digest state is missing", { code: "schema_mismatch" });
  }
  if (
    !isHex64(row.corpus_sum) ||
    !isHex64(row.chunk_sum) ||
    !isHex64(row.dense_sum) ||
    !isNonNegativeInteger(row.document_count) ||
    !isNonNegativeInteger(row.chunk_count)
  ) {
    throw new StorageError("Invalid projection digest state", { code: "schema_mismatch" });
  }
  return {
    corpusSum: row.corpus_sum,
    chunkSum: row.chunk_sum,
    denseSum: row.dense_sum,
    documentCount: row.document_count,
    chunkCount: row.chunk_count,
  };
}

export function writeProjectionDigestState(db: Db, state: DigestState): void {
  prepareCached(
    db,
    `INSERT INTO projection_state (
       id, corpus_sum, chunk_sum, dense_sum, document_count, chunk_count
     ) VALUES (1, ?, ?, ?, ?, ?)
     ON CONFLICT(id) DO UPDATE SET
       corpus_sum = excluded.corpus_sum,
       chunk_sum = excluded.chunk_sum,
       dense_sum = excluded.dense_sum,
       document_count = excluded.document_count,
       chunk_count = excluded.chunk_count`,
  ).run(state.corpusSum, state.chunkSum, state.denseSum, state.documentCount, state.chunkCount);
}

export function writeDocumentDigestContribution(
  db: Db,
  contribution: DocumentDigestContribution,
): void {
  prepareCached(
    db,
    `INSERT INTO document_digests (
       document_id, corpus_digest, chunk_digest, dense_digest, chunk_count
     ) VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(document_id) DO UPDATE SET
       corpus_digest = excluded.corpus_digest,
       chunk_digest = excluded.chunk_digest,
       dense_digest = excluded.dense_digest,
       chunk_count = excluded.chunk_count`,
  ).run(
    contribution.documentId,
    contribution.corpusDigest,
    contribution.chunkDigest,
    contribution.denseDigest,
    contribution.chunkCount,
  );
}

export function readDocumentDigestContributions(
  db: Db,
  documentIds: readonly string[],
): Map<string, DocumentDigestContribution> {
  const result = new Map<string, DocumentDigestContribution>();
  if (documentIds.length === 0) return result;
  const rows = prepareCached(
    db,
    `SELECT document_id, corpus_digest, chunk_digest, dense_digest, chunk_count
     FROM document_digests
     WHERE document_id IN (SELECT value FROM json_each(?))`,
  ).all(JSON.stringify([...new Set(documentIds)])) as DocumentDigestRow[];
  for (const row of rows) {
    if (
      !isHex64(row.corpus_digest) ||
      !isHex64(row.chunk_digest) ||
      !isHex64(row.dense_digest) ||
      !isNonNegativeInteger(row.chunk_count)
    ) {
      throw new StorageError(`Invalid document digest state for ${row.document_id}`, {
        code: "schema_mismatch",
      });
    }
    result.set(row.document_id, {
      documentId: row.document_id,
      corpusDigest: row.corpus_digest,
      chunkDigest: row.chunk_digest,
      denseDigest: row.dense_digest,
      chunkCount: row.chunk_count,
    });
  }
  return result;
}

function iterateCanonicalDocumentChunks(db: Db): IterableIterator<CanonicalDocumentChunkRow> {
  const statement = prepareCached(
    db,
    `SELECT d.id AS document_id,
            d.source_hash AS source_hash,
            c.id AS chunk_id,
            c.content_hash AS content_hash,
            c.embedding_text AS embedding_text
     FROM documents AS d
     LEFT JOIN chunks AS c ON c.document_id = d.id
     ORDER BY d.id ASC, c.chunk_index ASC, c.id ASC`,
  );
  return statement.iterate() as IterableIterator<CanonicalDocumentChunkRow>;
}

function collectCanonicalDocumentContributions(db: Db): DocumentDigestContribution[] {
  const contributions: DocumentDigestContribution[] = [];
  let currentDocumentId: string | null = null;
  let currentSourceHash = "";
  let currentChunks: DigestChunkInput[] = [];
  const flush = (): void => {
    if (currentDocumentId === null) return;
    contributions.push(
      computeDocumentDigestContribution({
        document: { id: currentDocumentId, sourceHash: currentSourceHash },
        chunks: currentChunks,
      }),
    );
  };
  for (const row of iterateCanonicalDocumentChunks(db)) {
    if (row.document_id !== currentDocumentId) {
      flush();
      currentDocumentId = row.document_id;
      currentSourceHash = row.source_hash;
      currentChunks = [];
    }
    if (row.chunk_id !== null && row.content_hash !== null && row.embedding_text !== null) {
      currentChunks.push({
        id: row.chunk_id,
        contentHash: row.content_hash,
        embeddingText: row.embedding_text,
      });
    }
  }
  flush();
  return contributions;
}

export function computeCanonicalDigestState(db: Db): DigestState {
  let state = emptyDigestState();
  for (const contribution of collectCanonicalDocumentContributions(db)) {
    state = addDigestContribution(state, contribution);
  }
  return state;
}

export function canonicalChunkHash(db: Db): string {
  return finalizeChunkHash(computeCanonicalDigestState(db));
}

export function rebuildDocumentDigests(db: Db): DigestState {
  prepareCached(db, "DELETE FROM document_digests").run();
  let state = emptyDigestState();
  for (const contribution of collectCanonicalDocumentContributions(db)) {
    writeDocumentDigestContribution(db, contribution);
    state = addDigestContribution(state, contribution);
  }
  writeProjectionDigestState(db, state);
  return state;
}
