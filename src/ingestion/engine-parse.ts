import { readFile } from "node:fs/promises";
import pMap from "p-map";
import type { Parser, ParserSource, SourceRef } from "../adapters.js";
import type { UserMetadata } from "../contracts/documents.js";
import type { IngestErrorInfo, IngestItemReport } from "../contracts/jobs.js";
import { makeDocumentId, sha256Hex } from "../domain/ids.js";
import type { IngestEvent } from "../domain/ingest.js";
import { NORMALIZER_VERSION } from "../domain/versions.js";
import { IngestCancelledError, ParserError } from "../errors.js";
import type { ArtifactStore } from "../storage/artifacts.js";
import type { EvidenceStore } from "../storage/evidence/index.js";
import type { DiscoveryEntry } from "./discovery.js";
import type { ParsedDocumentOutcome } from "./document-processor.js";
import { resolveIngestTarget } from "./versioning.js";

export type ParseOutcome =
  | ({ kind: "parsed" } & ParsedDocumentOutcome)
  | {
      kind: "skipped";
      entryIndex: number;
      ref: SourceRef;
      readPath: string;
      staged: boolean;
      documentId: string;
    }
  | {
      kind: "failed";
      entryIndex: number;
      ref: SourceRef;
      error: IngestErrorInfo;
    };

export interface ParseTarget {
  entryIndex: number;
  ref: SourceRef;
  readPath: string;
  metadata: UserMetadata;
  staged: boolean;
}

export interface ParseWaveInput {
  wave: readonly DiscoveryEntry[];
  waveStart: number;
  force: boolean;
  parseConcurrency: number;
  parser: Parser;
  store: EvidenceStore;
  artifacts: ArtifactStore;
  controller: AbortController;
  externalSignal: AbortSignal | undefined;
  emit: (event: IngestEvent) => void;
  throwIfCancelled: () => void;
  cancellationError: (signal: AbortSignal | undefined) => IngestCancelledError;
}

function buildParseTargets(wave: readonly DiscoveryEntry[], waveStart: number): ParseTarget[] {
  const parseTargets: ParseTarget[] = [];
  for (let offset = 0; offset < wave.length; offset += 1) {
    const entry = wave[offset];
    if (entry !== undefined && entry.kind === "source") {
      parseTargets.push({
        entryIndex: waveStart + offset,
        ref: entry.ref,
        readPath: entry.readPath,
        metadata: entry.metadata,
        staged: entry.staged,
      });
    }
  }
  return parseTargets;
}

export async function parseWave(input: ParseWaveInput): Promise<Map<number, ParseOutcome>> {
  const {
    wave,
    waveStart,
    force,
    parseConcurrency,
    parser,
    store,
    artifacts,
    controller,
    externalSignal,
    emit,
    throwIfCancelled,
    cancellationError,
  } = input;
  const parseTargets = buildParseTargets(wave, waveStart);
  const outcomes = await pMap(
    parseTargets,
    async ({ entryIndex, ref, readPath, metadata, staged }): Promise<ParseOutcome> => {
      try {
        emit({ type: "file", path: ref.path, status: "started", stage: "parse" });
        throwIfCancelled();
        const buffer = await readFile(readPath);
        throwIfCancelled();
        const bytes = new Uint8Array(buffer);
        const sourceHash = sha256Hex(bytes);
        const documentId = makeDocumentId(sourceHash);
        const source: ParserSource = { ...ref, documentId, sourceHash, bytes };
        const fingerprint = await parser.fingerprint(source);
        throwIfCancelled();
        const existingByHash = store.getDocumentByHash(sourceHash);
        const existingByPath = store.getDocumentsBySourcePath(ref.path);
        const expectedNormalizerVersion = parser.normalizerVersion ?? NORMALIZER_VERSION;
        const target = resolveIngestTarget({
          documentId,
          sourceHash,
          fingerprint,
          expectedNormalizerVersion,
          metadata,
          force,
          existingByHash,
          existingByPath,
        });
        if (target.kind === "skip") {
          return {
            kind: "skipped",
            entryIndex,
            ref,
            readPath,
            staged,
            documentId: target.documentId,
          };
        }
        const parseResult = await parser.parse(source, {
          cacheDir: artifacts.parseCacheDir,
          signal: controller.signal,
        });
        if (externalSignal?.aborted) throw cancellationError(externalSignal);
        return {
          kind: "parsed",
          entryIndex,
          ref,
          readPath,
          metadata,
          staged,
          bytes,
          sourceHash,
          documentId,
          fingerprint,
          version: target.version,
          replaceDocumentIds: target.replaceDocumentIds,
          parseResult,
        };
      } catch (error) {
        if (externalSignal?.aborted) throw cancellationError(externalSignal);
        if (error instanceof IngestCancelledError) throw cancellationError(externalSignal);
        if (error instanceof ParserError) {
          return {
            kind: "failed",
            entryIndex,
            ref,
            error: {
              stage: "parse",
              code: error.code,
              message: error.message,
              retryable: error.retryable,
            },
          };
        }
        controller.abort(error);
        throw error;
      }
    },
    { concurrency: parseConcurrency, signal: controller.signal },
  ).catch((error: unknown) => {
    if (externalSignal?.aborted) throw cancellationError(externalSignal);
    throw error;
  });

  const outcomeByIndex = new Map<number, ParseOutcome>();
  for (const outcome of outcomes) outcomeByIndex.set(outcome.entryIndex, outcome);
  return outcomeByIndex;
}

export function emitFailedItem(
  path: string,
  error: IngestErrorInfo,
  emit: (event: IngestEvent) => void,
): IngestItemReport {
  emit({ type: "file", path, status: "failed", error });
  return { path, status: "failed", error };
}

export function emitSkippedItem(
  path: string,
  documentId: string,
  emit: (event: IngestEvent) => void,
): IngestItemReport {
  emit({ type: "file", path, status: "skipped", documentId });
  return {
    path,
    status: "skipped",
    documentId,
    cacheHit: true,
    reason: "already_ingested",
  };
}
