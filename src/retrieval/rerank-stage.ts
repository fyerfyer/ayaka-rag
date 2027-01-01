import { raceWithAbort } from "../abort-signal.js";
import type { RetrievedChunk } from "../domain/chunks.js";
import type { StoredDocument } from "../domain/documents.js";
import { IndexNotReadyError, InvalidArgumentError, RerankError } from "../errors.js";
import { clipText, sanitizeErrorMessage } from "../logging.js";
import type { RerankClient } from "./rerank.js";
import { buildRerankCandidateText } from "./rerank-context.js";

export interface RerankResolution {
  enabled: boolean;
  skipCode: "not_configured" | "disabled" | "no_candidates";
}

export function resolveRerank(
  client: RerankClient | null,
  rerankEnabled: boolean | undefined,
  requested: boolean | undefined,
): RerankResolution {
  const globallyEnabled = client !== null && (rerankEnabled ?? true);
  if (requested === true) {
    if (client === null) {
      throw new InvalidArgumentError("Rerank was requested but no rerank endpoint is configured", {
        code: "rerank_not_configured",
      });
    }
    if (!globallyEnabled) {
      throw new InvalidArgumentError(
        "Rerank was requested but reranking is disabled by configuration",
        { code: "rerank_disabled" },
      );
    }
    return { enabled: true, skipCode: "no_candidates" };
  }
  if (requested === false) {
    return {
      enabled: false,
      skipCode: client === null ? "not_configured" : "disabled",
    };
  }
  if (client === null) return { enabled: false, skipCode: "not_configured" };
  if (!globallyEnabled) return { enabled: false, skipCode: "disabled" };
  return { enabled: true, skipCode: "no_candidates" };
}

export interface RerankCandidatesInput {
  client: RerankClient;
  queryText: string;
  queryTokens: readonly string[];
  queryHasExactIdentifiers: boolean;
  candidates: RetrievedChunk[];
  documentCache: Map<string, StoredDocument>;
  signal: AbortSignal | undefined;
}

export interface RerankCandidatesResult {
  ordered: RetrievedChunk[];
  candidates: number;
  retries: number;
}

export async function rerankCandidates(
  input: RerankCandidatesInput,
): Promise<RerankCandidatesResult> {
  const { client, candidates } = input;
  const pool = candidates.slice(0, client.maxCandidates);
  const texts = pool.map((candidate) => {
    const document = input.documentCache.get(candidate.documentId);
    if (document === undefined) {
      throw new IndexNotReadyError(
        `Chunk ${candidate.chunkId} references missing document ${candidate.documentId}; rebuild the index`,
        { code: "index_stale" },
      );
    }
    return buildRerankCandidateText({
      documentTitle: document.title,
      documentFilename: document.filename,
      sectionPath: candidate.sectionPath,
      content: candidate.text,
      maxTextChars: client.maxTextChars,
      queryHasExactIdentifiers: input.queryHasExactIdentifiers,
      queryTokens: input.queryTokens,
      dedupeMetadataWithContent: candidate.chunkType === "table_row",
    }).text;
  });
  try {
    const rerankPromise = client.rerank(
      input.queryText,
      texts,
      input.signal === undefined ? undefined : { signal: input.signal },
    );
    rerankPromise.catch(() => {});
    const result = await raceWithAbort(rerankPromise, input.signal, () => {
      return new RerankError("rerank request aborted", {
        code: "aborted",
        retryable: false,
        attempts: 1,
        cause: input.signal?.reason,
      });
    });
    const seen = new Set<number>();
    const reorderedPool: RetrievedChunk[] = [];
    for (const hit of result.hits) {
      if (
        !Number.isInteger(hit.index) ||
        hit.index < 0 ||
        hit.index >= pool.length ||
        seen.has(hit.index)
      ) {
        throw new RerankError("Rerank client returned an invalid candidate index", {
          code: "invalid_response",
          retryable: false,
          attempts: result.attempts,
        });
      }
      seen.add(hit.index);
      const candidate = pool[hit.index];
      if (candidate === undefined) continue;
      candidate.scores.rerank = hit.score;
      reorderedPool.push(candidate);
    }
    if (reorderedPool.length !== pool.length) {
      throw new RerankError("Rerank client did not return every candidate", {
        code: "invalid_response",
        retryable: false,
        attempts: result.attempts,
      });
    }
    return {
      ordered: [...reorderedPool, ...candidates.slice(pool.length)],
      candidates: pool.length,
      retries: Math.max(0, result.attempts - 1),
    };
  } catch (error) {
    throw error instanceof RerankError
      ? error
      : new RerankError(clipText(`Rerank failed: ${sanitizeErrorMessage(error)}`, 450), {
          code: "network_error",
          retryable: false,
          attempts: 1,
          cause: error,
        });
  }
}
