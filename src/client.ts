import path from "node:path";
import type { ResolvedQueueConfig } from "./config/index.js";
import type { RagConfig, RagDependencies } from "./contracts/config.js";
import type {
  DeleteDocumentsResult,
  DeleteDocumentsTargets,
  Document,
  IndexRepairReport,
  MediaAsset,
  SubmitDocumentInput,
  Table,
  TableCell,
} from "./contracts/documents.js";
import type { SubmitDocumentsOptions } from "./contracts/jobs.js";
import type { SearchOptions, SearchResult } from "./contracts/retrieval.js";
import type { KBStatus } from "./contracts/status.js";
import type { StoredDocument } from "./domain/documents.js";
import { AyakaRagError, InvalidArgumentError } from "./errors.js";
import { deleteDocuments as deleteDocumentsOperation } from "./ingestion/delete-documents.js";
import { inferMimeType } from "./ingestion/discovery.js";
import { type IngestInput, validateSubmitInputs } from "./ingestion/inputs.js";
import { repairVectorIndex } from "./ingestion/repair.js";
import { validateSubmitOptions } from "./queue/job-data.js";
import { JOB_HANDLE_CONSTRUCTION_TOKEN, JobHandle } from "./queue/job-handle.js";
import { inspectKbStatus } from "./retrieval/status.js";
import { openRagRuntime, type RagRuntime } from "./runtime/open-runtime.js";
import { assertSafePathSegment } from "./storage/artifacts.js";
import {
  assertIndexCompatibleFor,
  buildIndexCompatibilityExpectation,
} from "./storage/index-compat.js";
import { closeDatabase } from "./storage/sqlite.js";

function assertNonEmptyString(value: unknown, label: string): asserts value is string {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new InvalidArgumentError(`${label} must be a non-empty string`);
  }
}

function toPublicDocument(document: StoredDocument): Document {
  return {
    id: document.id,
    version: document.version,
    sourcePath: document.sourcePath,
    sourceHash: document.sourceHash,
    filename: document.filename,
    title: document.title,
    pageCount: document.pageCount,
    parserVersion: document.parserVersion,
    createdAt: document.createdAt,
    userMetadata: { ...document.userMetadata },
  };
}

let createRagInstance!: (deps: RagRuntime) => Rag;

export class Rag {
  private readonly deps: RagRuntime;
  private readonly activeOperations = new Set<Promise<unknown>>();
  private closed = false;
  private closePromise: Promise<void> | null = null;

  static {
    createRagInstance = (deps) => new Rag(deps);
  }

  private constructor(deps: RagRuntime) {
    this.deps = deps;
  }

  static async open(config: RagConfig, deps?: RagDependencies): Promise<Rag> {
    return await openRagInstance(config, deps);
  }

  async submitDocuments(
    inputs: SubmitDocumentInput | SubmitDocumentInput[],
    opts?: SubmitDocumentsOptions,
  ): Promise<JobHandle> {
    this.assertOpen();
    const parsedInputs = validateSubmitInputs(inputs);
    const options = validateSubmitOptions(opts);
    this.assertIndexCompatibleForWrite();
    await this.deps.queue.ensureWorkerStarted();
    const entries: IngestInput[] = [];
    const stagedPaths: string[] = [];
    try {
      for (const input of parsedInputs) {
        if (input.kind === "path") {
          entries.push({
            sourceKey: input.path,
            readPath: input.path,
            filename: path.basename(input.path) || "root",
            metadata: input.metadata,
            staged: false,
          });
        } else {
          const mimeType = input.mimeType ?? inferMimeType(input.filename);
          const stagedPath = this.deps.artifacts.stageSubmission(input.filename, input.data);
          stagedPaths.push(stagedPath);
          entries.push({
            sourceKey: `memory:${input.filename}`,
            readPath: stagedPath,
            filename: input.filename,
            ...(mimeType === undefined ? {} : { mimeType }),
            metadata: input.metadata,
            staged: true,
          });
        }
      }
      const { id } = await this.deps.queue.submit({
        entries,
        force: options.force,
      });
      return new JobHandle(
        JOB_HANDLE_CONSTRUCTION_TOKEN,
        { assertOpen: () => this.assertOpen() },
        this.deps.queue,
        id,
      );
    } catch (error) {
      for (const stagedPath of stagedPaths) {
        try {
          this.deps.artifacts.removeStagedSubmission(stagedPath);
        } catch {
          // Preserve the original submit failure.
        }
      }
      throw error;
    }
  }

  private assertIndexCompatibleForWrite(): void {
    const manifest = this.deps.store.getManifest();
    if (manifest === null) return;
    assertIndexCompatibleFor(
      manifest,
      buildIndexCompatibilityExpectation({
        resolved: this.deps.resolved,
        chunkingHash: this.deps.chunkingHash,
        vectorStore: this.deps.vectorStore,
      }),
    );
  }

  async listDocuments(): Promise<Document[]> {
    this.assertOpen();
    return this.deps.store.listDocuments().map(toPublicDocument);
  }

  async getDocument(documentId: string): Promise<Document | null> {
    this.assertOpen();
    assertNonEmptyString(documentId, "documentId");
    const document = this.deps.store.getDocument(documentId);
    return document === null ? null : toPublicDocument(document);
  }

  async deleteDocuments(targets: DeleteDocumentsTargets): Promise<DeleteDocumentsResult> {
    this.assertOpen();
    return await deleteDocumentsOperation(this.deps, targets, (operation) =>
      this.trackOperation(operation),
    );
  }

  async getTable(tableId: string): Promise<{ table: Table; cells: TableCell[] } | null> {
    this.assertOpen();
    assertNonEmptyString(tableId, "tableId");
    const table = this.deps.store.getTable(tableId);
    if (table === null) return null;
    return { table, cells: this.deps.store.getTableCells(tableId) };
  }

  async getMedia(documentId: string, assetName: string): Promise<MediaAsset | null> {
    this.assertOpen();
    assertSafePathSegment(documentId, "documentId");
    assertSafePathSegment(assetName, "assetName");
    const document = this.deps.store.getDocument(documentId);
    if (document === null) return null;
    const asset = this.deps.artifacts.readImageAsset(documentId, assetName);
    if (asset === null) return null;
    return {
      documentId,
      name: asset.name,
      mimeType: asset.mimeType,
      data: asset.data,
    };
  }

  async repairIndex(): Promise<IndexRepairReport> {
    this.assertOpen();
    const { resolved, store, vectorStore, embedder, chunkingHash } = this.deps;
    return await this.trackOperation(
      repairVectorIndex({
        dataDir: resolved.dataDir,
        store,
        vectorStore,
        embedder,
        embeddingModel: resolved.embedding.model,
        embeddingNormalize: resolved.embedding.normalize,
        embeddingMaxInputChars: resolved.embedding.maxInputChars,
        embeddingQueryPrefix: resolved.embedding.queryPrefix,
        embeddingDocumentPrefix: resolved.embedding.documentPrefix,
        embedBatchSize: resolved.embedding.batchSize,
        upsertBatchSize: resolved.ingest.upsertBatchSize,
        chunkingHash,
        lexical: this.deps.lexical,
      }),
    );
  }

  async search(query: string, opts?: SearchOptions): Promise<SearchResult> {
    this.assertOpen();
    return await this.trackOperation(this.deps.pipeline.search(query, opts));
  }

  async status(): Promise<KBStatus> {
    this.assertOpen();
    const { resolved, store, lexical, vectorStore, chunkingHash } = this.deps;
    return await this.trackOperation(
      inspectKbStatus({
        store,
        lexical,
        vectorStore,
        chunkingHash,
        embedding: {
          model: resolved.embedding.model,
          normalize: resolved.embedding.normalize,
          maxInputChars: resolved.embedding.maxInputChars,
          queryPrefix: resolved.embedding.queryPrefix,
          documentPrefix: resolved.embedding.documentPrefix,
        },
        dataDir: resolved.dataDir,
        language: resolved.language,
      }),
    );
  }

  async close(): Promise<void> {
    if (this.closePromise !== null) {
      return await this.closePromise;
    }
    this.closed = true;
    this.closePromise = this.performClose();
    return await this.closePromise;
  }

  private async trackOperation<T>(operation: Promise<T>): Promise<T> {
    this.activeOperations.add(operation);
    try {
      return await operation;
    } finally {
      this.activeOperations.delete(operation);
    }
  }

  private async performClose(): Promise<void> {
    const { queue, parser, vectorStore, embedder, rerank, db, instanceLock } = this.deps;
    let firstError: unknown;
    const attempt = async (action: () => Promise<void> | void): Promise<void> => {
      try {
        await action();
      } catch (error) {
        if (firstError === undefined) firstError = error;
      }
    };
    await attempt(() => queue.close());
    await attempt(async () => {
      await Promise.allSettled([...this.activeOperations]);
    });
    await attempt(() => parser.close());
    await attempt(() => vectorStore.close());
    await attempt(() => embedder.close());
    await attempt(async () => {
      if (rerank !== null) await rerank.close();
    });
    await attempt(() => {
      if (db.open) closeDatabase(db);
    });
    await attempt(() => instanceLock.release());
    if (firstError !== undefined) throw firstError;
  }

  private assertOpen(): void {
    if (this.closed) {
      throw new AyakaRagError("Rag instance is closed", { code: "closed" });
    }
  }
}

async function openRagInstance(
  config: RagConfig,
  deps?: RagDependencies,
  queueOverrides?: Partial<ResolvedQueueConfig>,
): Promise<Rag> {
  const runtime = await openRagRuntime(config, deps, queueOverrides);
  return createRagInstance(runtime);
}

export async function openRagInternal(
  config: RagConfig,
  deps?: RagDependencies,
  queueOverrides?: Partial<ResolvedQueueConfig>,
): Promise<Rag> {
  return await openRagInstance(config, deps, queueOverrides);
}
