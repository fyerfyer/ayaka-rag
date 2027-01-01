import path from "node:path";
import { isAbortSignalLike } from "../abort-signal.js";
import type { Parser, VectorStore } from "../adapters.js";
import { PROJECTION_CONFIG, PROJECTION_VERSION } from "../config/index.js";
import type { IngestItemReport, IngestReport } from "../contracts/jobs.js";
import type { AddDocumentsOptions, IngestEvent } from "../domain/ingest.js";
import { NORMALIZER_VERSION } from "../domain/versions.js";
import { InvalidArgumentError } from "../errors.js";
import { getChunkingHash } from "../indexing/chunking/index.js";
import type { TableProjectionLabels } from "../indexing/table-projections.js";
import type { LanguageResource } from "../resources.js";
import type { ArtifactStore } from "../storage/artifacts.js";
import type { EvidenceStore } from "../storage/evidence/index.js";
import {
  assertIndexCompatibleFor,
  buildIndexCompatibilityExpectationFromFields,
} from "../storage/index-compat.js";
import { IngestWriteLock } from "../storage/write-lock.js";
import { discoverEntries, inferMimeType } from "./discovery.js";
import { cancellationError, DocumentProcessor } from "./document-processor.js";
import { embeddingCompatibilityInput } from "./embedding-config.js";
import { emitFailedItem, emitSkippedItem, parseWave } from "./engine-parse.js";
import { type IngestInput, validateIngestInputs } from "./inputs.js";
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
      const ensuredCollections = new Map<string, true>();

      const items: IngestItemReport[] = [];
      const parseConcurrency = this.options.parseConcurrency;

      for (let waveStart = 0; waveStart < entries.length; waveStart += parseConcurrency) {
        throwIfCancelled();
        const wave = entries.slice(waveStart, waveStart + parseConcurrency);
        const outcomeByIndex = await parseWave({
          wave,
          waveStart,
          force: opts.force === true,
          parseConcurrency,
          parser: this.options.parser,
          store: this.options.store,
          artifacts: this.options.artifacts,
          controller,
          externalSignal,
          emit,
          throwIfCancelled,
          cancellationError,
        });

        for (let offset = 0; offset < wave.length; offset += 1) {
          const entry = wave[offset];
          if (entry === undefined) continue;
          const entryIndex = waveStart + offset;
          throwIfCancelled();
          if (entry.kind === "failed") {
            items.push(emitFailedItem(entry.path, entry.error, emit));
            continue;
          }
          const outcome = outcomeByIndex.get(entryIndex);
          if (outcome === undefined) {
            throw new Error(`Missing parse outcome for ${entry.ref.path}`);
          }
          if (outcome.kind === "failed") {
            items.push(emitFailedItem(outcome.ref.path, outcome.error, emit));
            continue;
          }
          if (outcome.kind === "skipped") {
            items.push(emitSkippedItem(outcome.ref.path, outcome.documentId, emit));
            continue;
          }
          // Re-resolve against the current store before committing: concurrent
          // parsing in this wave may have committed another entry with the same
          // content hash at a different path, or changed the same-path state.
          const refreshedTarget = resolveIngestTarget({
            documentId: outcome.documentId,
            sourceHash: outcome.sourceHash,
            fingerprint: outcome.fingerprint,
            expectedNormalizerVersion: this.options.parser.normalizerVersion ?? NORMALIZER_VERSION,
            metadata: outcome.metadata,
            force: opts.force === true,
            existingByHash: this.options.store.getDocumentByHash(outcome.sourceHash),
            existingByPath: this.options.store.getDocumentsBySourcePath(outcome.ref.path),
          });
          if (refreshedTarget.kind === "skip") {
            items.push(emitSkippedItem(outcome.ref.path, refreshedTarget.documentId, emit));
            continue;
          }
          const refreshedOutcome = {
            ...outcome,
            version: refreshedTarget.version,
            replaceDocumentIds: refreshedTarget.replaceDocumentIds,
          };
          const item = await this.documentProcessor.process(outcome.ref, refreshedOutcome, {
            emit,
            signal: controller.signal,
            externalSignal,
            throwIfCancelled,
            ensuredCollections,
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
    const compatibility = embeddingCompatibilityInput(this.options);
    assertIndexCompatibleFor(
      manifest,
      buildIndexCompatibilityExpectationFromFields({
        embedding: {
          model: compatibility.embeddingModel,
          normalize: compatibility.embeddingNormalize,
          maxInputChars: compatibility.embeddingMaxInputChars,
          queryPrefix: compatibility.embeddingQueryPrefix,
          documentPrefix: compatibility.embeddingDocumentPrefix,
        },
        chunkingHash: this.chunkingHash,
        projectionVersion: PROJECTION_VERSION,
        projections: PROJECTION_CONFIG,
        vectorStore: {
          name: this.options.vectorStore.name,
          collection: this.options.vectorStore.collection,
        },
      }),
    );
  }

  cleanupStagedInputs(inputs: readonly IngestInput[]): void {
    for (const input of inputs) {
      this.cleanupStaged(input.readPath, input.staged);
    }
  }

  cleanupOrphanedStagedInputs(referencedReadPaths: ReadonlySet<string>): void {
    this.options.artifacts.sweepUnreferencedStagedSubmissions(referencedReadPaths);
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
