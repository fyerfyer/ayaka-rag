import type { Block, ImageAsset, Page, SourceRef, VectorRecord, VectorStore } from "../adapters.js";
import { CHUNKING_CONFIG, PROJECTION_CONFIG, PROJECTION_VERSION } from "../config/index.js";
import type { Table, TableCell } from "../contracts/documents.js";
import type { Chunk } from "../domain/chunks.js";
import type { StoredDocument } from "../domain/documents.js";
import { sha256Hex } from "../domain/ids.js";
import type { IngestEvent } from "../domain/ingest.js";
import { EmbeddingError, IngestCancelledError, StorageError, VectorStoreError } from "../errors.js";
import { errorMessage } from "../logging.js";
import type { ArtifactStore } from "../storage/artifacts.js";
import type { EvidenceStore } from "../storage/evidence/index.js";
import type {
  CommitDocumentResult,
  OldChunkRef,
  ReplacedOldChunkRef,
} from "../storage/evidence/types.js";
import {
  assertIndexCompatibleFor,
  buildIndexCompatibilityExpectationFromFields,
} from "../storage/index-compat.js";
import { buildVectorRecords } from "./document.js";
import {
  type EmbeddingConfigOptions,
  embeddingCompatibilityInput,
  embeddingManifest,
} from "./embedding-config.js";
import { validateEmbeddingVectors } from "./embedding-vectors.js";

export interface DocumentUpsertDependencies extends EmbeddingConfigOptions {
  store: EvidenceStore;
  artifacts: ArtifactStore;
  embedder: {
    embedDocuments(texts: string[], options?: { signal?: AbortSignal }): Promise<number[][]>;
  };
  vectorStore: VectorStore;
  embedBatchSize: number;
  upsertBatchSize: number;
  chunkingHash: string;
}

export interface DocumentUpsertInput {
  ref: SourceRef;
  document: StoredDocument;
  pages: Page[];
  blocks: Block[];
  tables: Table[];
  cells: TableCell[];
  chunks: Chunk[];
  imageAssets: ImageAsset[];
  documentId: string;
  replaceDocumentIds: string[];
  artifactsAreNewDocument: boolean;
}

export interface DocumentUpsertContext {
  emit: (event: IngestEvent) => void;
  signal: AbortSignal;
  externalSignal: AbortSignal | undefined;
  throwIfCancelled: () => void;
  ensuredCollections: Map<string, true>;
  cancellationError: (signal: AbortSignal | undefined) => IngestCancelledError;
}

export async function embedAndCommitDocument(
  options: DocumentUpsertDependencies,
  input: DocumentUpsertInput,
  context: DocumentUpsertContext,
): Promise<CommitDocumentResult> {
  const { emit, signal, externalSignal, throwIfCancelled, cancellationError } = context;
  const {
    ref,
    document,
    pages,
    blocks,
    tables,
    cells,
    chunks,
    imageAssets,
    documentId,
    replaceDocumentIds,
    artifactsAreNewDocument,
  } = input;

  const oldRefs = options.store.getChunks(documentId).map((chunk) => ({
    documentId,
    chunkId: chunk.id,
    vectorHash: sha256Hex(chunk.embeddingText),
  }));
  const oldKeys = new Set(oldRefs.map((ref0) => `${ref0.chunkId}\u0000${ref0.vectorHash}`));
  const upsertedRefs: Array<{ chunkId: string; vectorHash: string }> = [];
  const pendingRecords: VectorRecord[] = [];
  let dimension: number | null = null;
  const total = chunks.length;
  let commit: CommitDocumentResult;
  let scheduledRecordCount = 0;
  type PendingUpsertResult = { ok: true } | { ok: false; error: unknown };
  let pendingUpsert: { done: Promise<PendingUpsertResult> } | null = null;

  const settlePendingUpsert = async (): Promise<PendingUpsertResult | null> => {
    const pending = pendingUpsert;
    if (pending === null) return null;
    pendingUpsert = null;
    return await pending.done;
  };
  const awaitPendingUpsert = async (): Promise<void> => {
    const result = await settlePendingUpsert();
    if (result !== null && !result.ok) throw result.error;
  };
  const scheduleUpsert = async (toUpsert: VectorRecord[]): Promise<void> => {
    if (pendingUpsert !== null) {
      await awaitPendingUpsert();
    }
    throwIfCancelled();
    const isFinalBatch = scheduledRecordCount + toUpsert.length >= total;
    scheduledRecordCount += toUpsert.length;
    const done = (async (): Promise<PendingUpsertResult> => {
      try {
        await options.vectorStore.upsert(toUpsert, { wait: isFinalBatch });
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
        return { ok: true };
      } catch (error) {
        return { ok: false, error };
      }
    })();
    pendingUpsert = { done };
  };

  try {
    for (let offset = 0; offset < total; offset += options.embedBatchSize) {
      throwIfCancelled();
      const batch = chunks.slice(offset, offset + options.embedBatchSize);
      const raw = await options.embedder.embedDocuments(
        batch.map((chunk) => chunk.embeddingText),
        { signal },
      );
      if (externalSignal?.aborted) throw cancellationError(externalSignal);
      const vectors = validateEmbeddingVectors(raw, batch.length, dimension);
      if (dimension === null) {
        const batchDimension = vectors[0]?.length ?? 0;
        dimension = batchDimension;
        const existingManifest = options.store.getManifest();
        if (existingManifest !== null && existingManifest.counts.chunks > 0) {
          const compatibility = embeddingCompatibilityInput(options);
          assertIndexCompatibleFor(
            existingManifest,
            buildIndexCompatibilityExpectationFromFields({
              embedding: {
                model: compatibility.embeddingModel,
                normalize: compatibility.embeddingNormalize,
                maxInputChars: compatibility.embeddingMaxInputChars,
                queryPrefix: compatibility.embeddingQueryPrefix,
                documentPrefix: compatibility.embeddingDocumentPrefix,
              },
              embeddingDimension: dimension,
              requirePositiveDimension: true,
              chunkingHash: options.chunkingHash,
              projectionVersion: PROJECTION_VERSION,
              projections: PROJECTION_CONFIG,
              vectorStore: {
                name: options.vectorStore.name,
                collection: options.vectorStore.collection,
              },
            }),
          );
        }
        const collectionName = options.vectorStore.collection ?? options.vectorStore.name;
        const spec = { name: collectionName, dimension, distance: "cosine" as const };
        const collectionKey = `${options.vectorStore.name}:${spec.dimension}:${spec.distance}`;
        if (!context.ensuredCollections.has(collectionKey)) {
          await options.vectorStore.ensureCollection(spec);
          context.ensuredCollections.set(collectionKey, true);
        }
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
      while (pendingRecords.length >= options.upsertBatchSize) {
        throwIfCancelled();
        const toUpsert = pendingRecords.splice(0, options.upsertBatchSize);
        await scheduleUpsert(toUpsert);
      }
    }
    while (pendingRecords.length > 0) {
      throwIfCancelled();
      const toUpsert = pendingRecords.splice(0, options.upsertBatchSize);
      await scheduleUpsert(toUpsert);
    }
    await awaitPendingUpsert();
    throwIfCancelled();
    if (dimension === null) {
      throw new EmbeddingError("Embedder returned no usable vector dimension", {
        code: "invalid_response",
        retryable: false,
      });
    }
    options.artifacts.saveImageAssets(documentId, imageAssets);
    commit = options.store.commitDocument({
      document,
      pages,
      blocks,
      tables,
      cells,
      chunks,
      chunking: CHUNKING_CONFIG,
      chunkingHash: options.chunkingHash,
      embedding: embeddingManifest(options, dimension),
      vectorStore: {
        name: options.vectorStore.name,
        collection: options.vectorStore.collection,
      },
      projections: PROJECTION_CONFIG,
      ...(replaceDocumentIds.length === 0 ? {} : { replaceDocumentIds }),
    });
  } catch (error) {
    await settlePendingUpsert();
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
        await options.vectorStore.delete(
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
    cleanupFailedNewDocumentArtifacts(
      options.artifacts,
      documentId,
      artifactsAreNewDocument,
      error,
    );
    if (externalSignal?.aborted || error instanceof IngestCancelledError) {
      if (error instanceof IngestCancelledError) throw error;
      throw cancellationError(externalSignal);
    }
    throw error;
  }
  return commit;
}

export function cleanupFailedNewDocumentArtifacts(
  artifacts: ArtifactStore,
  documentId: string,
  artifactsAreNewDocument: boolean,
  error: unknown,
): void {
  if (!artifactsAreNewDocument) return;
  try {
    artifacts.removeDocumentArtifacts(documentId);
  } catch (cleanupError) {
    throw new StorageError(
      `Document ingestion failed (${errorMessage(error)}) and artifact cleanup also failed: ${errorMessage(cleanupError)}`,
      { code: "artifact_error", cause: error },
    );
  }
}

export async function cleanupReplacedDocuments(
  artifacts: ArtifactStore,
  vectorStore: VectorStore,
  replacedOldChunks: ReplacedOldChunkRef[],
  replacedDocumentIds: string[],
): Promise<void> {
  if (replacedDocumentIds.length === 0) return;
  let firstError: unknown;
  if (replacedOldChunks.length > 0) {
    try {
      await vectorStore.delete(
        replacedOldChunks.map((ref) => ({
          documentId: ref.documentId,
          chunkId: ref.chunkId,
          vectorHash: ref.vectorHash,
        })),
      );
    } catch (error) {
      firstError = new VectorStoreError(
        `Failed to delete stale vector points for replaced documents ${replacedDocumentIds.join(", ")}: ${errorMessage(error)}`,
        { code: "cleanup_failed", retryable: false, cause: error },
      );
    }
  }
  for (const documentId of replacedDocumentIds) {
    try {
      artifacts.removeDocumentArtifacts(documentId);
    } catch (error) {
      if (firstError === undefined) firstError = error;
    }
  }
  if (firstError !== undefined) throw firstError;
}

export async function cleanupOldChunks(
  vectorStore: VectorStore,
  documentId: string,
  oldChunks: OldChunkRef[],
  newChunkHashes: Map<string, string>,
): Promise<void> {
  if (oldChunks.length === 0) return;
  const stale = oldChunks.filter(
    (oldChunk) => newChunkHashes.get(oldChunk.chunkId) !== oldChunk.vectorHash,
  );
  if (stale.length === 0) return;
  try {
    await vectorStore.delete(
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
