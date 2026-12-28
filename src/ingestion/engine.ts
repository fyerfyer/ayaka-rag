import { readFile } from "node:fs/promises";
import pMap from "p-map";
import { CHUNKING_CONFIG, PROJECTION_CONFIG, PROJECTION_VERSION } from "../config/index.js";
import {
  EmbeddingError,
  IngestCancelledError,
  InvalidArgumentError,
  ParserError,
  VectorStoreError,
} from "../errors.js";
import { buildDocumentChunks, getChunkingHash } from "../indexing/chunking.js";
import type { VectorRecord, VectorStore } from "../indexing/vectorstores/types.js";
import { errorMessage } from "../logging.js";
import {
  type AddDocumentsOptions,
  type IngestErrorInfo,
  type IngestEvent,
  type IngestItemReport,
  type IngestReport,
  makeDocumentId,
  NORMALIZER_VERSION,
  sha256Hex,
} from "../models.js";
import type { ArtifactStore } from "../storage/artifacts.js";
import type { EvidenceStore } from "../storage/evidence-store.js";
import { assertIndexCompatible as assertManifestCompatible } from "../storage/index-compat.js";
import { IngestWriteLock } from "../storage/write-lock.js";
import { discoverEntries } from "./discovery.js";
import { buildDocument, buildVectorRecords } from "./document.js";
import { validateEmbeddingVectors } from "./embedding-vectors.js";
import type { ParseResult, Parser, ParserSource, SourceRef } from "./parsers/types.js";
import { validateInputPaths } from "./paths.js";

export interface IngestionEngineOptions {
  store: EvidenceStore;
  artifacts: ArtifactStore;
  parser: Parser;
  embedder: { embed(texts: string[], options?: { signal?: AbortSignal }): Promise<number[][]> };
  vectorStore: VectorStore;
  embeddingModel: string;
  embeddingNormalize: boolean;
  parseConcurrency: number;
  embedBatchSize: number;
  upsertBatchSize: number;
}

type ParseOutcome =
  | {
      kind: "parsed";
      entryIndex: number;
      ref: SourceRef;
      bytes: Uint8Array;
      sourceHash: string;
      documentId: string;
      fingerprint: string;
      parseResult: ParseResult;
    }
  | {
      kind: "skipped";
      entryIndex: number;
      ref: SourceRef;
      documentId: string;
    }
  | {
      kind: "failed";
      entryIndex: number;
      ref: SourceRef;
      error: IngestErrorInfo;
    };

interface DocumentProcessContext {
  emit: (event: IngestEvent) => void;
  signal: AbortSignal;
  externalSignal: AbortSignal | undefined;
  throwIfCancelled: () => void;
}

function isAbortSignalLike(value: unknown): value is AbortSignal {
  if (typeof value !== "object" || value === null) return false;
  const candidate = value as Record<string, unknown>;
  return (
    typeof candidate.aborted === "boolean" &&
    typeof candidate.addEventListener === "function" &&
    typeof candidate.removeEventListener === "function"
  );
}

function cancellationError(signal: AbortSignal | undefined): IngestCancelledError {
  return new IngestCancelledError("Ingestion cancelled", {
    cause: signal?.reason,
  });
}

export class IngestionEngine {
  private readonly options: IngestionEngineOptions;

  constructor(options: IngestionEngineOptions) {
    this.options = options;
  }

  async addDocuments(
    paths: string | string[],
    opts: AddDocumentsOptions = {},
  ): Promise<IngestReport> {
    const rawPaths = validateInputPaths(paths);
    this.validateOptions(opts);
    const lock = new IngestWriteLock(this.options.artifacts.dataDir);
    return await lock.runExclusive("ingest-engine", async () => {
      return await this.runIngest(rawPaths, opts);
    });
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

  private async runIngest(rawPaths: string[], opts: AddDocumentsOptions): Promise<IngestReport> {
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
      const entries = await discoverEntries(rawPaths, this.options.parser);
      const emit = (event: IngestEvent): void => {
        opts.progress?.(event);
      };
      emit({ type: "discover", total: entries.length });

      const items: IngestItemReport[] = [];
      const parseConcurrency = this.options.parseConcurrency;

      for (let waveStart = 0; waveStart < entries.length; waveStart += parseConcurrency) {
        throwIfCancelled();
        const wave = entries.slice(waveStart, waveStart + parseConcurrency);
        const parseTargets: Array<{ entryIndex: number; ref: SourceRef }> = [];
        for (let offset = 0; offset < wave.length; offset += 1) {
          const entry = wave[offset];
          if (entry !== undefined && entry.kind === "source") {
            parseTargets.push({ entryIndex: waveStart + offset, ref: entry.ref });
          }
        }

        const outcomes = await pMap(
          parseTargets,
          async ({ entryIndex, ref }): Promise<ParseOutcome> => {
            try {
              emit({ type: "file", path: ref.path, status: "started", stage: "parse" });
              throwIfCancelled();
              const buffer = await readFile(ref.path);
              throwIfCancelled();
              const bytes = new Uint8Array(buffer);
              const sourceHash = sha256Hex(bytes);
              const documentId = makeDocumentId(sourceHash);
              const source: ParserSource = { ...ref, documentId, sourceHash, bytes };
              const fingerprint = await this.options.parser.fingerprint(source);
              throwIfCancelled();
              const existing = this.options.store.getDocumentByHash(sourceHash);
              if (
                existing !== null &&
                opts.force !== true &&
                existing.parserFingerprint === fingerprint &&
                existing.normalizerVersion === NORMALIZER_VERSION
              ) {
                return { kind: "skipped", entryIndex, ref, documentId: existing.id };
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
                bytes,
                sourceHash,
                documentId,
                fingerprint,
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
          const item = await this.processDocument(outcome.ref, outcome, {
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

  private async processDocument(
    ref: SourceRef,
    outcome: Extract<ParseOutcome, { kind: "parsed" }>,
    context: DocumentProcessContext,
  ): Promise<IngestItemReport> {
    const { emit, signal, externalSignal, throwIfCancelled } = context;
    const { bytes, sourceHash, documentId, fingerprint, parseResult } = outcome;
    const filename = ref.filename;
    throwIfCancelled();
    const chunks = buildDocumentChunks({
      documentId,
      blocks: parseResult.blocks,
      tables: parseResult.tables,
      cells: parseResult.cells,
      documentTitle: parseResult.title,
      imageAssets: parseResult.imageAssets,
    });
    this.options.artifacts.saveSource(documentId, filename, bytes);
    const document = buildDocument({ documentId, ref, sourceHash, fingerprint, parseResult });
    const pageCount = parseResult.pages.length;
    const blockCount = parseResult.blocks.length;
    const cacheHit = parseResult.cacheHit === true;

    if (chunks.length === 0) {
      this.options.artifacts.saveImageAssets(documentId, parseResult.imageAssets);
      const existingManifest = this.options.store.getManifest();
      const commit = this.options.store.commitDocument({
        document,
        pages: parseResult.pages,
        blocks: parseResult.blocks,
        tables: parseResult.tables,
        cells: parseResult.cells,
        chunks: [],
        chunking: CHUNKING_CONFIG,
        chunkingHash: getChunkingHash(),
        embedding: {
          model: this.options.embeddingModel,
          normalize: this.options.embeddingNormalize,
          dimension: existingManifest?.embedding.dimension ?? 0,
        },
        vectorStore: {
          name: this.options.vectorStore.name,
          collection: this.options.vectorStore.collection,
        },
        projections: PROJECTION_CONFIG,
      });
      await this.cleanupOldChunks(documentId, commit.oldChunks, new Map());
      emit({ type: "file", path: ref.path, status: "skipped", documentId });
      return {
        path: ref.path,
        status: "skipped",
        documentId,
        filename,
        sourceHash,
        pageCount,
        blockCount,
        chunkCount: 0,
        parserVersion: parseResult.parserVersion,
        cacheHit,
        reason: "no_chunks",
      };
    }

    const oldRefs = this.options.store.getChunks(documentId).map((chunk) => ({
      documentId,
      chunkId: chunk.id,
      vectorHash: sha256Hex(chunk.embeddingText),
    }));
    const oldKeys = new Set(oldRefs.map((ref0) => `${ref0.chunkId}\u0000${ref0.vectorHash}`));
    const upsertedRefs: Array<{ chunkId: string; vectorHash: string }> = [];
    const pendingRecords: VectorRecord[] = [];
    let dimension: number | null = null;
    const total = chunks.length;
    let commit: ReturnType<EvidenceStore["commitDocument"]>;

    try {
      for (let offset = 0; offset < total; offset += this.options.embedBatchSize) {
        throwIfCancelled();
        const batch = chunks.slice(offset, offset + this.options.embedBatchSize);
        const raw = await this.options.embedder.embed(
          batch.map((chunk) => chunk.embeddingText),
          { signal },
        );
        if (externalSignal?.aborted) throw cancellationError(externalSignal);
        const vectors = validateEmbeddingVectors(raw, batch.length, dimension);
        if (dimension === null) {
          const batchDimension = vectors[0]?.length ?? 0;
          dimension = batchDimension;
          const existingManifest = this.options.store.getManifest();
          if (existingManifest !== null && existingManifest.counts.chunks > 0) {
            assertManifestCompatible(existingManifest, {
              embeddingModel: this.options.embeddingModel,
              embeddingNormalize: this.options.embeddingNormalize,
              embeddingDimension: dimension,
              requirePositiveDimension: true,
              chunkingHash: getChunkingHash(),
              projectionVersion: PROJECTION_VERSION,
              projections: PROJECTION_CONFIG,
              vectorStore: {
                name: this.options.vectorStore.name,
                collection: this.options.vectorStore.collection,
              },
            });
          }
          await this.options.vectorStore.ensureCollection({
            name: this.options.vectorStore.collection ?? this.options.vectorStore.name,
            dimension,
            distance: "cosine",
          });
        }
        const records = buildVectorRecords(documentId, batch, vectors);
        pendingRecords.push(...records);
        emit({
          type: "progress",
          path: ref.path,
          stage: "embed",
          completed: Math.min(offset + batch.length, total),
          total,
        });
        while (pendingRecords.length >= this.options.upsertBatchSize) {
          throwIfCancelled();
          const toUpsert = pendingRecords.splice(0, this.options.upsertBatchSize);
          await this.options.vectorStore.upsert(toUpsert);
          for (const record of toUpsert) {
            upsertedRefs.push({ chunkId: record.chunkId, vectorHash: record.vectorHash });
          }
          emit({
            type: "progress",
            path: ref.path,
            stage: "upsert",
            completed: upsertedRefs.length,
            total,
          });
        }
      }
      while (pendingRecords.length > 0) {
        throwIfCancelled();
        const toUpsert = pendingRecords.splice(0, this.options.upsertBatchSize);
        await this.options.vectorStore.upsert(toUpsert);
        for (const record of toUpsert) {
          upsertedRefs.push({ chunkId: record.chunkId, vectorHash: record.vectorHash });
        }
        emit({
          type: "progress",
          path: ref.path,
          stage: "upsert",
          completed: upsertedRefs.length,
          total,
        });
      }
      throwIfCancelled();
      if (dimension === null) {
        throw new EmbeddingError("Embedder returned no usable vector dimension", {
          code: "invalid_response",
          retryable: false,
        });
      }
      this.options.artifacts.saveImageAssets(documentId, parseResult.imageAssets);
      commit = this.options.store.commitDocument({
        document,
        pages: parseResult.pages,
        blocks: parseResult.blocks,
        tables: parseResult.tables,
        cells: parseResult.cells,
        chunks,
        chunking: CHUNKING_CONFIG,
        chunkingHash: getChunkingHash(),
        embedding: {
          model: this.options.embeddingModel,
          normalize: this.options.embeddingNormalize,
          dimension,
        },
        vectorStore: {
          name: this.options.vectorStore.name,
          collection: this.options.vectorStore.collection,
        },
        projections: PROJECTION_CONFIG,
      });
    } catch (error) {
      const seen = new Set<string>();
      const newOnly: Array<{ chunkId: string; vectorHash: string }> = [];
      for (const ref0 of upsertedRefs) {
        const key = `${ref0.chunkId}\u0000${ref0.vectorHash}`;
        if (oldKeys.has(key) || seen.has(key)) continue;
        seen.add(key);
        newOnly.push(ref0);
      }
      if (newOnly.length > 0) {
        try {
          await this.options.vectorStore.delete(
            newOnly.map((record) => ({
              documentId,
              chunkId: record.chunkId,
              vectorHash: record.vectorHash,
            })),
          );
        } catch (cleanupError) {
          throw new VectorStoreError(
            `Document upsert/commit failed (${errorMessage(error)}) and vector cleanup also failed: ${errorMessage(cleanupError)}`,
            { code: "cleanup_failed", retryable: false, cause: error },
          );
        }
      }
      if (externalSignal?.aborted || error instanceof IngestCancelledError) {
        if (error instanceof IngestCancelledError) throw error;
        throw cancellationError(externalSignal);
      }
      throw error;
    }

    await this.cleanupOldChunks(
      documentId,
      commit.oldChunks,
      new Map(chunks.map((chunk) => [chunk.id, sha256Hex(chunk.embeddingText)])),
    );
    emit({ type: "file", path: ref.path, status: "done", documentId });
    return {
      path: ref.path,
      status: "ingested",
      documentId,
      filename,
      sourceHash,
      pageCount,
      blockCount,
      chunkCount: chunks.length,
      parserVersion: parseResult.parserVersion,
      cacheHit,
    };
  }

  private assertIndexCompatible(): void {
    const manifest = this.options.store.getManifest();
    if (manifest === null) return;
    assertManifestCompatible(manifest, {
      embeddingModel: this.options.embeddingModel,
      embeddingNormalize: this.options.embeddingNormalize,
      chunkingHash: getChunkingHash(),
      projectionVersion: PROJECTION_VERSION,
      projections: PROJECTION_CONFIG,
      vectorStore: {
        name: this.options.vectorStore.name,
        collection: this.options.vectorStore.collection,
      },
    });
  }

  private async cleanupOldChunks(
    documentId: string,
    oldChunks: Array<{ chunkId: string; vectorHash: string }>,
    newChunkHashes: Map<string, string>,
  ): Promise<void> {
    if (oldChunks.length === 0) return;
    const stale = oldChunks.filter(
      (oldChunk) => newChunkHashes.get(oldChunk.chunkId) !== oldChunk.vectorHash,
    );
    if (stale.length === 0) return;
    try {
      await this.options.vectorStore.delete(
        stale.map((oldChunk) => ({
          documentId,
          chunkId: oldChunk.chunkId,
          vectorHash: oldChunk.vectorHash,
        })),
      );
    } catch (error) {
      throw new VectorStoreError(
        `Failed to delete stale vector points for document ${documentId}: ${errorMessage(error)}`,
        { code: "cleanup_failed", retryable: false, cause: error },
      );
    }
  }
}
