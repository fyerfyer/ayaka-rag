import type { ParseResult, SourceRef, VectorStore } from "../adapters.js";
import { CHUNKING_CONFIG, PROJECTION_CONFIG } from "../config/index.js";
import type { UserMetadata } from "../contracts/documents.js";
import type { IngestItemReport } from "../contracts/jobs.js";
import { sha256Hex } from "../domain/ids.js";
import type { IngestEvent } from "../domain/ingest.js";
import { IngestCancelledError } from "../errors.js";
import { buildDocumentChunks } from "../indexing/chunking/index.js";
import type { TableProjectionLabels } from "../indexing/table-projections.js";
import type { LanguageResource } from "../resources.js";
import { type ArtifactStore, assignUniqueImageAssetNames } from "../storage/artifacts.js";
import type { EvidenceStore } from "../storage/evidence/index.js";
import { buildDocument } from "./document.js";
import {
  cleanupFailedNewDocumentArtifacts,
  cleanupOldChunks,
  cleanupReplacedDocuments,
  embedAndCommitDocument,
} from "./document-upsert.js";
import { type EmbeddingConfigOptions, embeddingManifest } from "./embedding-config.js";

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
  ensuredCollections: Map<string, true>;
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
    const { emit } = context;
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
    context.throwIfCancelled();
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
        cleanupFailedNewDocumentArtifacts(
          this.options.artifacts,
          documentId,
          artifactsAreNewDocument,
          error,
        );
        throw error;
      }
      await cleanupOldChunks(this.options.vectorStore, documentId, commit.oldChunks, new Map());
      await cleanupReplacedDocuments(
        this.options.artifacts,
        this.options.vectorStore,
        commit.replacedOldChunks,
        commit.replacedDocumentIds,
      );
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

    const commit = await embedAndCommitDocument(
      this.options,
      {
        ref,
        document,
        pages: parseResult.pages,
        blocks,
        tables: parseResult.tables,
        cells: parseResult.cells,
        chunks,
        imageAssets,
        documentId,
        replaceDocumentIds,
        artifactsAreNewDocument,
      },
      {
        emit,
        signal: context.signal,
        externalSignal: context.externalSignal,
        throwIfCancelled: context.throwIfCancelled,
        ensuredCollections: context.ensuredCollections,
        cancellationError,
      },
    );

    await cleanupOldChunks(
      this.options.vectorStore,
      documentId,
      commit.oldChunks,
      new Map(chunks.map((chunk) => [chunk.id, sha256Hex(chunk.embeddingText)])),
    );
    await cleanupReplacedDocuments(
      this.options.artifacts,
      this.options.vectorStore,
      commit.replacedOldChunks,
      commit.replacedDocumentIds,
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
}
