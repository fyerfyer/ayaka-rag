import { CHUNKING_CONFIG, PROJECTION_CONFIG, PROJECTION_VERSION } from "../config/index.js";
import { EmbeddingError, IngestCancelledError, StorageError, VectorStoreError } from "../errors.js";
import { buildDocumentChunks } from "../indexing/chunking.js";
import type { TableProjectionLabels } from "../indexing/table-projections.js";
import type { VectorRecord, VectorStore } from "../indexing/vectorstores/types.js";
import { errorMessage } from "../logging.js";
import {
  type IngestEvent,
  type IngestItemReport,
  sha256Hex,
  type UserMetadata,
} from "../models.js";
import type { LanguageResource } from "../resources.js";
import { type ArtifactStore, assignUniqueImageAssetNames } from "../storage/artifacts.js";
import type { EvidenceStore } from "../storage/evidence-store.js";
import { assertIndexCompatible as assertManifestCompatible } from "../storage/index-compat.js";
import { buildDocument, buildVectorRecords } from "./document.js";
import {
  type EmbeddingConfigOptions,
  embeddingCompatibilityInput,
  embeddingManifest,
} from "./embedding-config.js";
import { validateEmbeddingVectors } from "./embedding-vectors.js";
import type { ParseResult, SourceRef } from "./parsers/types.js";

export interface ParsedDocumentOutcome {
  entryIndex: number;
  ref: SourceRef;
  readPath: string;
  metadata: UserMetadata;
  staged: boolean;
  bytes: Uint8Array;
  sourceHash: string;
  documentId: string;
  fingerprint: string;
  version: number;
  replaceDocumentIds: string[];
  parseResult: ParseResult;
}

export interface DocumentProcessContext {
  emit: (event: IngestEvent) => void;
  signal: AbortSignal;
  externalSignal: AbortSignal | undefined;
  throwIfCancelled: () => void;
}

export interface DocumentProcessorOptions extends EmbeddingConfigOptions {
  store: EvidenceStore;
  artifacts: ArtifactStore;
  embedder: {
    embedDocuments(texts: string[], options?: { signal?: AbortSignal }): Promise<number[][]>;
  };
  vectorStore: VectorStore;
  embedBatchSize: number;
  upsertBatchSize: number;
  languageResource?: LanguageResource;
  tableProjectionLabels?: TableProjectionLabels;
  chunkingHash: string;
}

export function cancellationError(signal: AbortSignal | undefined): IngestCancelledError {
  return new IngestCancelledError("Ingestion cancelled", {
    cause: signal?.reason,
  });
}

export class DocumentProcessor {
  private readonly options: DocumentProcessorOptions;

  constructor(options: DocumentProcessorOptions) {
    this.options = options;
  }

  async process(
    ref: SourceRef,
    outcome: ParsedDocumentOutcome,
    context: DocumentProcessContext,
  ): Promise<IngestItemReport> {
    const { emit, signal, externalSignal, throwIfCancelled } = context;
    const {
      bytes,
      sourceHash,
      documentId,
      fingerprint,
      version,
      replaceDocumentIds,
      parseResult,
      metadata,
    } = outcome;
    const filename = ref.filename;
    throwIfCancelled();
    const imageAssets = assignUniqueImageAssetNames(parseResult.imageAssets);
    const imageAssetNames = new Map(imageAssets.map((asset) => [asset.blockId, asset.name]));
    const blocks = parseResult.blocks.map((block) => {
      const normalizedName = imageAssetNames.get(block.id);
      if (normalizedName === undefined || block.metadata.image_asset === undefined) return block;
      return { ...block, metadata: { ...block.metadata, image_asset: normalizedName } };
    });
    const chunks = buildDocumentChunks({
      documentId,
      blocks,
      tables: parseResult.tables,
      cells: parseResult.cells,
      documentTitle: parseResult.title,
      documentFilename: filename,
      documentSourcePath: ref.path,
      imageAssets,
      language: this.options.languageResource?.language ?? "en",
      ...(this.options.tableProjectionLabels === undefined
        ? {}
        : { tableProjectionLabels: this.options.tableProjectionLabels }),
    });
    const artifactsAreNewDocument = this.options.store.getDocument(documentId) === null;
    this.options.artifacts.saveSource(documentId, filename, bytes);
    const document = buildDocument({
      documentId,
      version,
      ref,
      sourceHash,
      fingerprint,
      parseResult: { ...parseResult, blocks, imageAssets },
      userMetadata: metadata,
    });
    const pageCount = parseResult.pages.length;
    const blockCount = parseResult.blocks.length;
    const cacheHit = parseResult.cacheHit === true;

    if (chunks.length === 0) {
      let commit: ReturnType<EvidenceStore["commitDocument"]>;
      try {
        this.options.artifacts.saveImageAssets(documentId, imageAssets);
        const existingManifest = this.options.store.getManifest();
        commit = this.options.store.commitDocument({
          document,
          pages: parseResult.pages,
          blocks,
          tables: parseResult.tables,
          cells: parseResult.cells,
          chunks: [],
          chunking: CHUNKING_CONFIG,
          chunkingHash: this.options.chunkingHash,
          embedding: embeddingManifest(this.options, existingManifest?.embedding.dimension ?? 0),
          vectorStore: {
            name: this.options.vectorStore.name,
            collection: this.options.vectorStore.collection,
          },
          projections: PROJECTION_CONFIG,
          ...(replaceDocumentIds.length === 0 ? {} : { replaceDocumentIds }),
        });
      } catch (error) {
        this.cleanupFailedNewDocumentArtifacts(documentId, artifactsAreNewDocument, error);
        throw error;
      }
      await this.cleanupOldChunks(documentId, commit.oldChunks, new Map());
      await this.cleanupReplacedDocuments(commit.replacedOldChunks, commit.replacedDocumentIds);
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
        const raw = await this.options.embedder.embedDocuments(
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
              ...embeddingCompatibilityInput(this.options),
              embeddingDimension: dimension,
              requirePositiveDimension: true,
              chunkingHash: this.options.chunkingHash,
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
      this.options.artifacts.saveImageAssets(documentId, imageAssets);
      commit = this.options.store.commitDocument({
        document,
        pages: parseResult.pages,
        blocks,
        tables: parseResult.tables,
        cells: parseResult.cells,
        chunks,
        chunking: CHUNKING_CONFIG,
        chunkingHash: this.options.chunkingHash,
        embedding: embeddingManifest(this.options, dimension),
        vectorStore: {
          name: this.options.vectorStore.name,
          collection: this.options.vectorStore.collection,
        },
        projections: PROJECTION_CONFIG,
        ...(replaceDocumentIds.length === 0 ? {} : { replaceDocumentIds }),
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
      this.cleanupFailedNewDocumentArtifacts(documentId, artifactsAreNewDocument, error);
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
    await this.cleanupReplacedDocuments(commit.replacedOldChunks, commit.replacedDocumentIds);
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

  private cleanupFailedNewDocumentArtifacts(
    documentId: string,
    artifactsAreNewDocument: boolean,
    error: unknown,
  ): void {
    if (!artifactsAreNewDocument) return;
    try {
      this.options.artifacts.removeDocumentArtifacts(documentId);
    } catch (cleanupError) {
      throw new StorageError(
        `Document ingestion failed (${errorMessage(error)}) and artifact cleanup also failed: ${errorMessage(cleanupError)}`,
        { code: "artifact_error", cause: error },
      );
    }
  }

  private async cleanupReplacedDocuments(
    replacedOldChunks: Array<{ documentId: string; chunkId: string; vectorHash: string }>,
    replacedDocumentIds: string[],
  ): Promise<void> {
    if (replacedDocumentIds.length === 0) return;
    if (replacedOldChunks.length > 0) {
      try {
        await this.options.vectorStore.delete(
          replacedOldChunks.map((ref) => ({
            documentId: ref.documentId,
            chunkId: ref.chunkId,
            vectorHash: ref.vectorHash,
          })),
        );
      } catch (error) {
        throw new VectorStoreError(
          `Failed to delete stale vector points for replaced documents ${replacedDocumentIds.join(", ")}: ${errorMessage(error)}`,
          { code: "cleanup_failed", retryable: false, cause: error },
        );
      }
    }
    for (const documentId of replacedDocumentIds) {
      this.options.artifacts.removeDocumentArtifacts(documentId);
    }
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
