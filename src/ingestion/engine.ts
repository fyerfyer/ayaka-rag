import type { Dirent, Stats } from "node:fs";
import { readdir, readFile, stat } from "node:fs/promises";
import path from "node:path";
import pMap from "p-map";
import { EmbeddingError, InvalidArgumentError, ParserError, VectorStoreError } from "../errors.js";
import { CHUNKING_CONFIG, chunkBlocks } from "../indexing/chunking.js";
import type { VectorRecord, VectorStore } from "../indexing/vectorstores/types.js";
import {
  type AddDocumentsOptions,
  type Chunk,
  type Document,
  type IngestErrorInfo,
  type IngestEvent,
  type IngestItemReport,
  type IngestReport,
  makeDocumentId,
  NORMALIZER_VERSION,
  sha256Hex,
  stableHashWithLength,
  utcNow,
} from "../models.js";
import type { ArtifactStore } from "../storage/artifacts.js";
import type { EvidenceStore } from "../storage/evidence-store.js";
import { assertIndexCompatible as assertManifestCompatible } from "../storage/index-compat.js";
import { canonicalJson } from "../storage/sqlite.js";
import type { ParseResult, Parser, ParserSource, SourceRef } from "./parsers/types.js";

export function getChunkingHash(): string {
  return stableHashWithLength(32, canonicalJson(CHUNKING_CONFIG));
}

export interface IngestionEngineOptions {
  store: EvidenceStore;
  artifacts: ArtifactStore;
  parser: Parser;
  embedder: { embed(texts: string[], options?: { signal?: AbortSignal }): Promise<number[][]> };
  vectorStore: VectorStore;
  embeddingModel: string;
  embeddingNormalize: boolean;
  parseConcurrency: number;
  upsertBatchSize: number;
}

const MIME_TYPES: Record<string, string> = {
  pdf: "application/pdf",
  doc: "application/msword",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  ppt: "application/vnd.ms-powerpoint",
  pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  xls: "application/vnd.ms-excel",
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  rtf: "application/rtf",
  odt: "application/vnd.oasis.opendocument.text",
  ods: "application/vnd.oasis.opendocument.spreadsheet",
  odp: "application/vnd.oasis.opendocument.presentation",
  epub: "application/epub+zip",
  ofd: "application/ofd",
  html: "text/html",
  htm: "text/html",
  mhtml: "multipart/related",
  csv: "text/csv",
  tsv: "text/tab-separated-values",
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  webp: "image/webp",
  bmp: "image/bmp",
};

interface DiscoveredSource {
  kind: "source";
  ref: SourceRef;
}

interface DiscoveredFailure {
  kind: "failed";
  path: string;
  error: IngestErrorInfo;
}

type DiscoveryEntry = DiscoveredSource | DiscoveredFailure;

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

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function validatePaths(input: string | string[]): string[] {
  let raw: unknown = input;
  if (typeof input === "string") raw = [input];
  if (!Array.isArray(raw)) {
    throw new InvalidArgumentError("paths must be a string or an array of strings");
  }
  const paths: string[] = [];
  for (const item of raw as unknown[]) {
    if (typeof item !== "string" || item.trim().length === 0) {
      throw new InvalidArgumentError("paths must contain non-empty strings");
    }
    paths.push(item);
  }
  return paths;
}

function extensionOf(filename: string): string | undefined {
  const dot = filename.lastIndexOf(".");
  if (dot <= 0 || dot === filename.length - 1) return undefined;
  return filename.slice(dot + 1).toLowerCase();
}

function makeSourceRef(filePath: string): SourceRef {
  const filename = path.basename(filePath);
  const extension = extensionOf(filename);
  const mimeType = extension === undefined ? undefined : MIME_TYPES[extension];
  if (mimeType === undefined) return { path: filePath, filename };
  return { path: filePath, filename, mimeType };
}

function stripFinalExtension(filename: string): string {
  const dotIndex = filename.lastIndexOf(".");
  if (dotIndex <= 0) return filename;
  return filename.slice(0, dotIndex);
}

function pageRange(pageStart: number, pageEnd: number): number[] {
  const pages: number[] = [];
  if (pageEnd < pageStart) return pages;
  for (let page = pageStart; page <= pageEnd; page += 1) pages.push(page);
  return pages;
}

function buildDocument(input: {
  documentId: string;
  ref: SourceRef;
  sourceHash: string;
  fingerprint: string;
  parseResult: ParseResult;
}): Document {
  const { parseResult } = input;
  return {
    id: input.documentId,
    sourcePath: input.ref.path,
    sourceHash: input.sourceHash,
    filename: input.ref.filename,
    title: parseResult.title || stripFinalExtension(input.ref.filename),
    pageCount: parseResult.pages.length,
    parserVersion: parseResult.parserVersion,
    parserFingerprint: input.fingerprint,
    normalizerVersion: parseResult.normalizerVersion,
    createdAt: utcNow(),
    metadata: parseResult.metadata ?? {},
  };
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
    const rawPaths = validatePaths(paths);
    this.assertIndexCompatible();
    const entries = await this.discover(rawPaths);
    const emit = (event: IngestEvent): void => {
      opts.progress?.(event);
    };
    emit({ type: "discover", total: entries.length });

    const indexedSources: Array<{ index: number; ref: SourceRef }> = [];
    entries.forEach((entry, index) => {
      if (entry.kind === "source") indexedSources.push({ index, ref: entry.ref });
    });

    const controller = new AbortController();
    const outcomes = await pMap(
      indexedSources,
      async ({ index, ref }): Promise<ParseOutcome> => {
        try {
          emit({ type: "file", path: ref.path, status: "started", stage: "parse" });
          const buffer = await readFile(ref.path);
          const bytes = new Uint8Array(buffer);
          const sourceHash = sha256Hex(bytes);
          const documentId = makeDocumentId(sourceHash);
          const source: ParserSource = { ...ref, documentId, sourceHash, bytes };
          const fingerprint = await this.options.parser.fingerprint(source);
          const existing = this.options.store.getDocumentByHash(sourceHash);
          if (
            existing !== null &&
            opts.force !== true &&
            existing.parserFingerprint === fingerprint &&
            existing.normalizerVersion === NORMALIZER_VERSION
          ) {
            return { kind: "skipped", entryIndex: index, ref, documentId: existing.id };
          }
          const parseResult = await this.options.parser.parse(source, {
            cacheDir: this.options.artifacts.parseCacheDir,
            signal: controller.signal,
          });
          return {
            kind: "parsed",
            entryIndex: index,
            ref,
            bytes,
            sourceHash,
            documentId,
            fingerprint,
            parseResult,
          };
        } catch (error) {
          if (error instanceof ParserError) {
            return {
              kind: "failed",
              entryIndex: index,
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
      { concurrency: this.options.parseConcurrency, signal: controller.signal },
    );

    const outcomeByIndex = new Map<number, ParseOutcome>();
    for (const outcome of outcomes) outcomeByIndex.set(outcome.entryIndex, outcome);

    const items: IngestItemReport[] = [];
    for (let index = 0; index < entries.length; index += 1) {
      const entry = entries[index];
      if (entry === undefined) continue;
      if (entry.kind === "failed") {
        emit({ type: "file", path: entry.path, status: "failed", error: entry.error });
        items.push({ path: entry.path, status: "failed", error: entry.error });
        continue;
      }

      const outcome = outcomeByIndex.get(index);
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

      const { ref, bytes, sourceHash, documentId, fingerprint, parseResult } = outcome;
      const filename = ref.filename;
      const chunks = chunkBlocks({
        documentId,
        blocks: parseResult.blocks,
        documentTitle: parseResult.title,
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
        });
        await this.cleanupOldChunks(documentId, commit.oldChunks, new Map());
        items.push({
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
        });
        emit({ type: "file", path: ref.path, status: "skipped", documentId });
        continue;
      }

      const vectors = await this.embedChunks(chunks);
      const dimension = vectors[0]?.length ?? 0;
      const existingManifest = this.options.store.getManifest();
      if (existingManifest !== null && existingManifest.counts.chunks > 0) {
        assertManifestCompatible(existingManifest, {
          embeddingModel: this.options.embeddingModel,
          embeddingNormalize: this.options.embeddingNormalize,
          embeddingDimension: dimension,
          requirePositiveDimension: true,
          chunkingHash: getChunkingHash(),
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
      const records = this.buildRecords(documentId, chunks, vectors);
      const oldRefs = this.options.store.getChunks(documentId).map((chunk) => ({
        documentId,
        chunkId: chunk.id,
        vectorHash: sha256Hex(chunk.embeddingText),
      }));
      const upsertedRecords: VectorRecord[] = [];
      let commit: ReturnType<EvidenceStore["commitDocument"]>;
      try {
        await this.upsertBatches(ref.path, records, emit, upsertedRecords);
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
        });
      } catch (error) {
        const oldKeys = new Set(oldRefs.map((ref) => `${ref.chunkId}\u0000${ref.vectorHash}`));
        const newOnly = upsertedRecords
          .filter((record) => !oldKeys.has(`${record.chunkId}\u0000${record.vectorHash}`))
          .map((record) => ({
            documentId,
            chunkId: record.chunkId,
            vectorHash: record.vectorHash,
          }));
        if (newOnly.length > 0) {
          try {
            await this.options.vectorStore.delete(newOnly);
          } catch (cleanupError) {
            throw new VectorStoreError(
              `Document upsert/commit failed (${errorMessage(error)}) and vector cleanup also failed: ${errorMessage(cleanupError)}`,
              { code: "cleanup_failed", retryable: false, cause: error },
            );
          }
        }
        throw error;
      }
      await this.cleanupOldChunks(
        documentId,
        commit.oldChunks,
        new Map(chunks.map((chunk) => [chunk.id, sha256Hex(chunk.embeddingText)])),
      );
      items.push({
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
      });
      emit({ type: "file", path: ref.path, status: "done", documentId });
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
  }

  private async discover(rawPaths: string[]): Promise<DiscoveryEntry[]> {
    const seenKeys = new Set<string>();
    const entries: DiscoveryEntry[] = [];
    for (const inputPath of rawPaths) {
      const key = path.resolve(inputPath);
      if (seenKeys.has(key)) continue;
      seenKeys.add(key);
      const stats = await this.statPath(inputPath);
      if (stats.isDirectory()) {
        const refs: SourceRef[] = [];
        await this.walkDirectory(inputPath, seenKeys, refs);
        refs.sort((left, right) => (left.path < right.path ? -1 : left.path > right.path ? 1 : 0));
        for (const ref of refs) entries.push({ kind: "source", ref });
        continue;
      }
      if (!stats.isFile()) {
        throw new InvalidArgumentError(`Path is not a regular file or directory: ${inputPath}`);
      }
      const ref = makeSourceRef(inputPath);
      if (this.options.parser.supports(ref)) {
        entries.push({ kind: "source", ref });
      } else {
        entries.push({
          kind: "failed",
          path: inputPath,
          error: {
            stage: "discover",
            code: "unsupported_source",
            message: `Unsupported source: ${ref.filename}`,
            retryable: false,
          },
        });
      }
    }
    return entries;
  }

  private async statPath(inputPath: string): Promise<Stats> {
    try {
      return await stat(inputPath);
    } catch (error) {
      throw new InvalidArgumentError(`Cannot access path ${inputPath}: ${errorMessage(error)}`, {
        code: "invalid_argument",
        cause: error,
      });
    }
  }

  private async walkDirectory(
    directory: string,
    seenKeys: Set<string>,
    refs: SourceRef[],
  ): Promise<void> {
    let entries: Dirent[];
    try {
      entries = await readdir(directory, { withFileTypes: true });
    } catch (error) {
      throw new InvalidArgumentError(`Cannot read directory ${directory}: ${errorMessage(error)}`, {
        code: "invalid_argument",
        cause: error,
      });
    }
    for (const entry of entries) {
      if (entry.name.startsWith(".")) continue;
      const fullPath = path.join(directory, entry.name);
      if (entry.isDirectory()) {
        await this.walkDirectory(fullPath, seenKeys, refs);
        continue;
      }
      if (!entry.isFile()) continue;
      const key = path.resolve(fullPath);
      if (seenKeys.has(key)) continue;
      const ref = makeSourceRef(fullPath);
      if (!this.options.parser.supports(ref)) continue;
      seenKeys.add(key);
      refs.push(ref);
    }
  }

  private async embedChunks(chunks: Chunk[]): Promise<number[][]> {
    const raw: unknown = await this.options.embedder.embed(
      chunks.map((chunk) => chunk.embeddingText),
    );
    if (!Array.isArray(raw) || raw.length !== chunks.length) {
      const received = Array.isArray(raw) ? raw.length : "a non-array value";
      throw new EmbeddingError(
        `Embedder returned ${received} vectors for ${chunks.length} chunks`,
        { code: "invalid_response", retryable: false },
      );
    }
    const vectors: number[][] = [];
    let dimension: number | null = null;
    for (const row of raw as unknown[]) {
      if (!Array.isArray(row) || row.length === 0) {
        throw new EmbeddingError("Embedder returned an empty or non-array vector", {
          code: "invalid_response",
          retryable: false,
        });
      }
      const vector: number[] = [];
      for (const value of row as unknown[]) {
        if (typeof value !== "number" || !Number.isFinite(value)) {
          throw new EmbeddingError("Embedder returned a non-finite or non-numeric vector value", {
            code: "invalid_response",
            retryable: false,
          });
        }
        vector.push(value);
      }
      if (dimension === null) {
        dimension = vector.length;
      } else if (vector.length !== dimension) {
        throw new EmbeddingError(
          `Embedder returned vectors with inconsistent dimensions: expected ${dimension}, received ${vector.length}`,
          { code: "dimension_mismatch", retryable: false },
        );
      }
      vectors.push(vector);
    }
    if (dimension === null || dimension <= 0) {
      throw new EmbeddingError("Embedder returned no usable vector dimension", {
        code: "invalid_response",
        retryable: false,
      });
    }
    return vectors;
  }

  private buildRecords(documentId: string, chunks: Chunk[], vectors: number[][]): VectorRecord[] {
    return chunks.map((chunk, index) => {
      const vector = vectors[index];
      if (vector === undefined) {
        throw new EmbeddingError(`Missing embedding vector for chunk ${chunk.id}`, {
          code: "invalid_response",
          retryable: false,
        });
      }
      return {
        documentId,
        chunkId: chunk.id,
        vectorHash: sha256Hex(chunk.embeddingText),
        vector,
        payload: {
          documentId,
          chunkId: chunk.id,
          vectorHash: sha256Hex(chunk.embeddingText),
          chunkType: chunk.chunkType,
          pages: pageRange(chunk.pageStart, chunk.pageEnd),
          chunkIndex: chunk.chunkIndex,
          sectionPath: [...chunk.sectionPath],
          blockIds: [...chunk.blockIds],
          tableId: null,
          rowIndex: null,
          cellIds: [],
          headerPath: [],
          unit: "",
        },
      };
    });
  }

  private async upsertBatches(
    sourcePath: string,
    records: VectorRecord[],
    emit: (event: IngestEvent) => void,
    upserted: VectorRecord[],
  ): Promise<void> {
    const batchSize = this.options.upsertBatchSize;
    if (!Number.isInteger(batchSize) || batchSize < 1) {
      throw new InvalidArgumentError("upsertBatchSize must be a positive integer");
    }
    for (let offset = 0; offset < records.length; offset += batchSize) {
      const batch = records.slice(offset, offset + batchSize);
      await this.options.vectorStore.upsert(batch);
      upserted.push(...batch);
      emit({
        type: "progress",
        path: sourcePath,
        stage: "upsert",
        completed: Math.min(offset + batch.length, records.length),
        total: records.length,
      });
    }
  }

  private assertIndexCompatible(): void {
    const manifest = this.options.store.getManifest();
    if (manifest === null) return;
    assertManifestCompatible(manifest, {
      embeddingModel: this.options.embeddingModel,
      embeddingNormalize: this.options.embeddingNormalize,
      chunkingHash: getChunkingHash(),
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
