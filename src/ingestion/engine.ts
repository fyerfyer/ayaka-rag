import { readFile } from "node:fs/promises";
import path from "node:path";
import pMap from "p-map";
import { isAbortSignalLike } from "../abort-signal.js";
import { PROJECTION_CONFIG, PROJECTION_VERSION } from "../config/index.js";
import { IngestCancelledError, InvalidArgumentError, ParserError } from "../errors.js";
import { getChunkingHash } from "../indexing/chunking.js";
import type { TableProjectionLabels } from "../indexing/table-projections.js";
import type { VectorStore } from "../indexing/vectorstores/types.js";
import {
  type AddDocumentsOptions,
  type IngestErrorInfo,
  type IngestEvent,
  type IngestItemReport,
  type IngestReport,
  makeDocumentId,
  NORMALIZER_VERSION,
  sha256Hex,
  type UserMetadata,
} from "../models.js";
import type { LanguageResource } from "../resources.js";
import type { ArtifactStore } from "../storage/artifacts.js";
import type { EvidenceStore } from "../storage/evidence-store.js";
import { assertIndexCompatible as assertManifestCompatible } from "../storage/index-compat.js";
import { IngestWriteLock } from "../storage/write-lock.js";
import { discoverEntries, inferMimeType } from "./discovery.js";
import {
  cancellationError,
  DocumentProcessor,
  type ParsedDocumentOutcome,
} from "./document-processor.js";
import { embeddingCompatibilityInput } from "./embedding-config.js";
import { type IngestInput, validateIngestInputs } from "./inputs.js";
import type { Parser, ParserSource, SourceRef } from "./parsers/types.js";
import { validateInputPaths } from "./paths.js";
import { resolveIngestTarget } from "./versioning.js";

export interface IngestionEngineOptions {
  store: EvidenceStore;
  artifacts: ArtifactStore;
  parser: Parser;
  embedder: {
    embedDocuments(texts: string[], options?: { signal?: AbortSignal }): Promise<number[][]>;
  };
  vectorStore: VectorStore;
  embeddingModel: string;
  embeddingNormalize: boolean;
  embeddingMaxInputChars?: number;
  embeddingQueryPrefix?: string;
  embeddingDocumentPrefix?: string;
  parseConcurrency: number;
  embedBatchSize: number;
  upsertBatchSize: number;
  languageResource?: LanguageResource;
  tableProjectionLabels?: TableProjectionLabels;
  chunkingHash?: string;
}

type ParseOutcome =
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

export class IngestionEngine {
  private readonly options: IngestionEngineOptions;
  private readonly tableProjectionLabels: TableProjectionLabels | undefined;
  private readonly chunkingHash: string;
  private readonly documentProcessor: DocumentProcessor;

  constructor(options: IngestionEngineOptions) {
    this.options = options;
    this.tableProjectionLabels =
      options.tableProjectionLabels ?? options.languageResource?.tableProjection;
    this.chunkingHash =
      options.chunkingHash ??
      (options.languageResource !== undefined
        ? getChunkingHash(options.languageResource)
        : this.tableProjectionLabels === undefined
          ? getChunkingHash()
          : getChunkingHash({ language: "en", tableProjection: this.tableProjectionLabels }));
    this.documentProcessor = new DocumentProcessor({
      store: options.store,
      artifacts: options.artifacts,
      embedder: options.embedder,
      vectorStore: options.vectorStore,
      embeddingModel: options.embeddingModel,
      embeddingNormalize: options.embeddingNormalize,
      embeddingMaxInputChars: options.embeddingMaxInputChars,
      embeddingQueryPrefix: options.embeddingQueryPrefix,
      embeddingDocumentPrefix: options.embeddingDocumentPrefix,
      embedBatchSize: options.embedBatchSize,
      upsertBatchSize: options.upsertBatchSize,
      languageResource: options.languageResource,
      tableProjectionLabels: this.tableProjectionLabels,
      chunkingHash: this.chunkingHash,
    });
  }

  async addDocuments(
    inputs: string | string[] | IngestInput[],
    opts: AddDocumentsOptions = {},
  ): Promise<IngestReport> {
    const normalizedInputs = this.normalizeInputs(inputs);
    this.validateOptions(opts);
    const lock = new IngestWriteLock(this.options.artifacts.dataDir);
    return await lock.runExclusive("ingest-engine", async () => {
      return await this.runIngest(normalizedInputs, opts);
    });
  }

  private normalizeInputs(inputs: unknown): IngestInput[] {
    if (
      typeof inputs === "string" ||
      (Array.isArray(inputs) && inputs.every((item) => typeof item === "string"))
    ) {
      const rawPaths = validateInputPaths(inputs);
      return rawPaths.map((rawPath) => {
        const resolved = path.resolve(rawPath);
        const filename = path.basename(resolved) || "root";
        const mimeType = inferMimeType(filename);
        return {
          sourceKey: resolved,
          readPath: resolved,
          filename,
          ...(mimeType === undefined ? {} : { mimeType }),
          metadata: {},
          staged: false,
        };
      });
    }
    if (Array.isArray(inputs)) {
      if (inputs.some((item) => typeof item === "string")) {
        throw new InvalidArgumentError("inputs must not mix strings and input objects");
      }
      return validateIngestInputs(inputs);
    }
    throw new InvalidArgumentError("inputs must be a string or an array of paths or input objects");
  }

  private validateOptions(opts: AddDocumentsOptions): void {
    if (typeof opts !== "object" || opts === null || Array.isArray(opts)) {
      throw new InvalidArgumentError("options must be an object");
    }
    if (opts.force !== undefined && typeof opts.force !== "boolean") {
      throw new InvalidArgumentError("force must be a boolean");
    }
    if (opts.progress !== undefined && typeof opts.progress !== "function") {
      throw new InvalidArgumentError("progress must be a function");
    }
    if (opts.signal !== undefined && !isAbortSignalLike(opts.signal)) {
      throw new InvalidArgumentError("signal must be an AbortSignal");
    }
    if (!Number.isInteger(this.options.parseConcurrency) || this.options.parseConcurrency < 1) {
      throw new InvalidArgumentError("parseConcurrency must be a positive integer");
    }
    if (!Number.isInteger(this.options.embedBatchSize) || this.options.embedBatchSize < 1) {
      throw new InvalidArgumentError("embedBatchSize must be a positive integer");
    }
    if (!Number.isInteger(this.options.upsertBatchSize) || this.options.upsertBatchSize < 1) {
      throw new InvalidArgumentError("upsertBatchSize must be a positive integer");
    }
  }

  private async runIngest(inputs: IngestInput[], opts: AddDocumentsOptions): Promise<IngestReport> {
    const externalSignal = opts.signal;
    if (externalSignal?.aborted) throw cancellationError(externalSignal);
    const controller = new AbortController();
    const onExternalAbort = (): void => {
      controller.abort(externalSignal?.reason);
    };
    externalSignal?.addEventListener("abort", onExternalAbort, { once: true });
    const throwIfCancelled = (): void => {
      if (externalSignal?.aborted) throw cancellationError(externalSignal);
    };

    try {
      throwIfCancelled();
      this.assertIndexCompatible();
      const entries = await discoverEntries(inputs, this.options.parser);
      const emit = (event: IngestEvent): void => {
        opts.progress?.(event);
      };
      emit({ type: "discover", total: entries.length });

      const items: IngestItemReport[] = [];
      const parseConcurrency = this.options.parseConcurrency;

      for (let waveStart = 0; waveStart < entries.length; waveStart += parseConcurrency) {
        throwIfCancelled();
        const wave = entries.slice(waveStart, waveStart + parseConcurrency);
        const parseTargets: Array<{
          entryIndex: number;
          ref: SourceRef;
          readPath: string;
          metadata: UserMetadata;
          staged: boolean;
        }> = [];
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
              const fingerprint = await this.options.parser.fingerprint(source);
              throwIfCancelled();
              const existingByHash = this.options.store.getDocumentByHash(sourceHash);
              const existingByPath = this.options.store.getDocumentsBySourcePath(ref.path);
              const expectedNormalizerVersion =
                this.options.parser.normalizerVersion ?? NORMALIZER_VERSION;
              const target = resolveIngestTarget({
                documentId,
                sourceHash,
                fingerprint,
                expectedNormalizerVersion,
                metadata,
                force: opts.force === true,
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
              const parseResult = await this.options.parser.parse(source, {
                cacheDir: this.options.artifacts.parseCacheDir,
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

        for (let offset = 0; offset < wave.length; offset += 1) {
          const entry = wave[offset];
          if (entry === undefined) continue;
          const entryIndex = waveStart + offset;
          throwIfCancelled();
          if (entry.kind === "failed") {
            emit({ type: "file", path: entry.path, status: "failed", error: entry.error });
            items.push({ path: entry.path, status: "failed", error: entry.error });
            continue;
          }
          const outcome = outcomeByIndex.get(entryIndex);
          if (outcome === undefined) {
            throw new Error(`Missing parse outcome for ${entry.ref.path}`);
          }
          if (outcome.kind === "failed") {
            emit({ type: "file", path: outcome.ref.path, status: "failed", error: outcome.error });
            items.push({ path: outcome.ref.path, status: "failed", error: outcome.error });
            continue;
          }
          if (outcome.kind === "skipped") {
            emit({
              type: "file",
              path: outcome.ref.path,
              status: "skipped",
              documentId: outcome.documentId,
            });
            items.push({
              path: outcome.ref.path,
              status: "skipped",
              documentId: outcome.documentId,
              cacheHit: true,
              reason: "already_ingested",
            });
            continue;
          }
          const item = await this.documentProcessor.process(outcome.ref, outcome, {
            emit,
            signal: controller.signal,
            externalSignal,
            throwIfCancelled,
          });
          items.push(item);
        }
      }

      let ingested = 0;
      let skipped = 0;
      let failed = 0;
      for (const item of items) {
        if (item.status === "ingested") ingested += 1;
        else if (item.status === "skipped") skipped += 1;
        else failed += 1;
      }

      return {
        total: items.length,
        ingested,
        skipped,
        failed,
        items,
        indexVersion: this.options.store.getManifest()?.indexVersion ?? null,
      };
    } finally {
      externalSignal?.removeEventListener("abort", onExternalAbort);
    }
  }

  private assertIndexCompatible(): void {
    const manifest = this.options.store.getManifest();
    if (manifest === null) return;
    assertManifestCompatible(manifest, {
      ...embeddingCompatibilityInput(this.options),
      chunkingHash: this.chunkingHash,
      projectionVersion: PROJECTION_VERSION,
      projections: PROJECTION_CONFIG,
      vectorStore: {
        name: this.options.vectorStore.name,
        collection: this.options.vectorStore.collection,
      },
    });
  }

  cleanupStagedInputs(inputs: readonly IngestInput[]): void {
    for (const input of inputs) {
      this.cleanupStaged(input.readPath, input.staged);
    }
  }

  private cleanupStaged(readPath: string, staged: boolean): void {
    if (!staged) return;
    try {
      this.options.artifacts.removeStagedSubmission(readPath);
    } catch {
      // Cleanup must not mask the ingestion outcome or the original error.
    }
  }
}
