import path from "node:path";
import {
  PROJECTION_CONFIG,
  PROJECTION_VERSION,
  type RagConfig,
  type RagDependencies,
  type ResolvedConfig,
  type ResolvedQueueConfig,
  resolveConfig,
} from "./config/index.js";
import {
  AyakaRagError,
  ConfigError,
  InvalidArgumentError,
  StorageError,
  VectorStoreError,
} from "./errors.js";
import { getChunkingHash } from "./indexing/chunking.js";
import { EmbeddingClient } from "./indexing/embeddings.js";
import { LexicalIndex } from "./indexing/lexical.js";
import { QdrantVectorStore } from "./indexing/vectorstores/qdrant.js";
import type { VectorStore } from "./indexing/vectorstores/types.js";
import { inferMimeType } from "./ingestion/discovery.js";
import { IngestionEngine } from "./ingestion/engine.js";
import { type IngestInput, validateSubmitInputs } from "./ingestion/inputs.js";
import { MinerUAdapter } from "./ingestion/parsers/mineru/index.js";
import type { Parser } from "./ingestion/parsers/types.js";
import { repairVectorIndex } from "./ingestion/repair.js";
import { clipText, errorMessage } from "./logging.js";
import type {
  DeleteDocumentsResult,
  DeleteDocumentsTargets,
  Document,
  IndexRepairReport,
  KBStatus,
  KBStatusIssue,
  KBStatusIssueCode,
  MediaAsset,
  SearchOptions,
  SearchResult,
  SubmitDocumentInput,
  SubmitDocumentsOptions,
  Table,
  TableCell,
} from "./models.js";
import { validateSubmitOptions } from "./queue/job-data.js";
import { JOB_HANDLE_CONSTRUCTION_TOKEN, JobHandle } from "./queue/job-handle.js";
import { SqliteQueueBackend } from "./queue/sqlite-backend.js";
import { loadLanguageResource } from "./resources.js";
import { RetrievalPipeline } from "./retrieval/pipeline.js";
import { RerankClient } from "./retrieval/rerank.js";
import { ArtifactStore, assertSafePathSegment } from "./storage/artifacts.js";
import { EvidenceStore } from "./storage/evidence-store.js";
import { assertIndexCompatible, indexCompatibilityIssues } from "./storage/index-compat.js";
import { RagInstanceLock } from "./storage/instance-lock.js";
import { type Db, openDatabase } from "./storage/sqlite.js";
import { IngestWriteLock } from "./storage/write-lock.js";

function assertNonEmptyString(value: unknown, label: string): asserts value is string {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new InvalidArgumentError(`${label} must be a non-empty string`);
  }
}

function validateDeleteDocumentsTargets(input: unknown): {
  documentIds: string[];
  paths: string[];
} {
  if (typeof input !== "object" || input === null || Array.isArray(input)) {
    throw new InvalidArgumentError("deleteDocuments targets must be an object");
  }
  const record = input as Record<string, unknown>;
  for (const key of Object.keys(record)) {
    if (key !== "documentIds" && key !== "paths") {
      throw new InvalidArgumentError(`Unknown deleteDocuments target field: ${key}`);
    }
  }
  const parseTargets = (key: "documentIds" | "paths", resolvePaths: boolean): string[] => {
    const raw = record[key];
    if (raw === undefined) return [];
    if (!Array.isArray(raw)) {
      throw new InvalidArgumentError(`targets.${key} must be an array of non-empty strings`);
    }
    const result: string[] = [];
    for (const item of raw) {
      if (typeof item !== "string" || item.trim().length === 0) {
        throw new InvalidArgumentError(`targets.${key} must contain non-empty strings`);
      }
      result.push(resolvePaths ? path.resolve(item) : item);
    }
    return result;
  };
  const documentIds = parseTargets("documentIds", false);
  const paths = parseTargets("paths", true);
  if (documentIds.length === 0 && paths.length === 0) {
    throw new InvalidArgumentError(
      "deleteDocuments requires at least one non-empty documentIds or paths array",
    );
  }
  return { documentIds, paths };
}

interface RagRuntime {
  resolved: ResolvedConfig;
  chunkingHash: string;
  db: Db;
  store: EvidenceStore;
  artifacts: ArtifactStore;
  parser: Parser;
  vectorStore: VectorStore;
  embedder: EmbeddingClient;
  rerank: RerankClient | null;
  lexical: LexicalIndex;
  engine: IngestionEngine;
  pipeline: RetrievalPipeline;
  queue: SqliteQueueBackend;
  instanceLock: RagInstanceLock;
}

// Assigned by Rag's static block so the private constructor stays inaccessible while
// the module-level openRagInstance factory can build instances.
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
    assertIndexCompatible(manifest, {
      embeddingModel: this.deps.resolved.embedding.model,
      embeddingNormalize: this.deps.resolved.embedding.normalize,
      embeddingMaxInputChars: this.deps.resolved.embedding.maxInputChars,
      embeddingQueryPrefix: this.deps.resolved.embedding.queryPrefix,
      embeddingDocumentPrefix: this.deps.resolved.embedding.documentPrefix,
      chunkingHash: this.deps.chunkingHash,
      projectionVersion: PROJECTION_VERSION,
      projections: PROJECTION_CONFIG,
      vectorStore: {
        name: this.deps.vectorStore.name,
        collection: this.deps.vectorStore.collection,
      },
    });
  }

  async listDocuments(): Promise<Document[]> {
    this.assertOpen();
    return this.deps.store.listDocuments();
  }

  async getDocument(documentId: string): Promise<Document | null> {
    this.assertOpen();
    assertNonEmptyString(documentId, "documentId");
    return this.deps.store.getDocument(documentId);
  }

  async deleteDocuments(targets: DeleteDocumentsTargets): Promise<DeleteDocumentsResult> {
    this.assertOpen();
    const normalized = validateDeleteDocumentsTargets(targets);
    const lock = new IngestWriteLock(this.deps.resolved.dataDir);
    return await this.trackOperation(
      lock.runExclusive("delete-documents", async () => {
        const { store, vectorStore, artifacts } = this.deps;
        const found: Document[] = [];
        const foundIds = new Set<string>();
        const missing: DeleteDocumentsResult["missing"] = [];
        const addFound = (document: Document): void => {
          if (foundIds.has(document.id)) return;
          foundIds.add(document.id);
          found.push(document);
        };
        for (const documentId of normalized.documentIds) {
          const document = store.getDocument(documentId);
          if (document === null) {
            missing.push({ kind: "documentId", value: documentId });
          } else {
            addFound(document);
          }
        }
        for (const sourcePath of normalized.paths) {
          const documents = store.getDocumentsBySourcePath(sourcePath);
          if (documents.length === 0) {
            missing.push({ kind: "path", value: sourcePath });
          } else {
            for (const document of documents) addFound(document);
          }
        }
        if (found.length === 0) {
          return { deleted: [], missing };
        }
        const result = store.deleteDocuments(found.map((document) => document.id));
        try {
          if (result.vectorRefs.length > 0) {
            await vectorStore.delete(result.vectorRefs);
          }
        } catch (error) {
          throw new VectorStoreError(
            `Failed to delete vector points for deleted documents: ${errorMessage(error)}`,
            { code: "cleanup_failed", retryable: false, cause: error },
          );
        }
        for (const document of result.deleted) {
          try {
            artifacts.removeDocumentArtifacts(document.id);
          } catch (error) {
            if (error instanceof StorageError) throw error;
            throw new StorageError(
              `Failed to remove artifacts for document ${document.id}: ${errorMessage(error)}`,
              { code: "artifact_error", cause: error },
            );
          }
        }
        return {
          deleted: result.deleted.map((document) => ({
            documentId: document.id,
            sourcePath: document.sourcePath,
            version: document.version,
          })),
          missing,
        };
      }),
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
    return await this.trackOperation(this.performStatus());
  }

  private async performStatus(): Promise<KBStatus> {
    const { resolved, store, lexical, vectorStore } = this.deps;
    const counts = store.counts();
    const manifest = store.getManifest();
    const localEmpty = counts.documents === 0 && counts.chunks === 0 && manifest === null;
    const issues: KBStatusIssue[] = [];
    const addIssue = (code: KBStatusIssueCode, message: string): void => {
      issues.push({ code, message });
    };

    if (!localEmpty) {
      if (manifest === null) {
        addIssue(
          "manifest_missing",
          "index manifest is missing; ingest documents to rebuild the index",
        );
      }
      if (counts.chunks === 0) {
        addIssue("no_chunks", "index contains no chunks; ingest documents with text content");
      }
      if (manifest !== null) {
        const corpusHash = store.corpusHash();
        if (corpusHash !== manifest.corpusHash) {
          addIssue(
            "index_stale",
            `corpus hash ${corpusHash} does not match manifest corpus hash ${manifest.corpusHash}`,
          );
        }
        const chunkHash = store.chunkHash();
        if (chunkHash !== manifest.chunkHash) {
          addIssue(
            "index_stale",
            `chunk hash ${chunkHash} does not match manifest chunk hash ${manifest.chunkHash}`,
          );
        }
        const denseTextHash = store.denseTextHash();
        if (denseTextHash !== manifest.denseTextHash) {
          addIssue(
            "index_stale",
            `dense text hash ${denseTextHash} does not match manifest dense text hash ${manifest.denseTextHash}`,
          );
        }
        for (const issue of indexCompatibilityIssues(manifest, {
          embeddingModel: resolved.embedding.model,
          embeddingNormalize: resolved.embedding.normalize,
          embeddingMaxInputChars: resolved.embedding.maxInputChars,
          embeddingQueryPrefix: resolved.embedding.queryPrefix,
          embeddingDocumentPrefix: resolved.embedding.documentPrefix,
          requirePositiveDimension: counts.chunks > 0,
          chunkingHash: this.deps.chunkingHash,
          projectionVersion: PROJECTION_VERSION,
          projections: PROJECTION_CONFIG,
          vectorStore: { name: vectorStore.name, collection: vectorStore.collection },
        })) {
          addIssue(issue.code, issue.message);
        }
        const projectionIssue = lexical.projectionIssue();
        if (projectionIssue !== null) {
          addIssue("projection_missing", `lexical projection is not ready: ${projectionIssue}`);
        }
        if (
          manifest.counts.documents !== counts.documents ||
          manifest.counts.chunks !== counts.chunks
        ) {
          addIssue(
            "index_stale",
            `manifest counts documents=${manifest.counts.documents}, chunks=${manifest.counts.chunks} do not match stored counts documents=${counts.documents}, chunks=${counts.chunks}`,
          );
        }
      }
    }

    let vectorStatus: KBStatus["vectorStore"];
    try {
      const vectorCount = await vectorStore.count();
      const matchesChunks = vectorCount === counts.chunks;
      vectorStatus = { count: vectorCount, matchesChunks, error: null };
      if (!localEmpty && !matchesChunks) {
        addIssue(
          "vector_count_mismatch",
          `vector store count ${vectorCount} does not match chunk count ${counts.chunks}`,
        );
      }
    } catch (error) {
      const message = clipText(errorMessage(error));
      vectorStatus = { count: null, matchesChunks: null, error: message };
      addIssue("vector_store_unavailable", `vector store unavailable: ${message}`);
    }

    let state: KBStatus["state"];
    if (localEmpty && issues.length === 0) {
      state = "empty";
    } else if (!localEmpty && issues.length === 0 && manifest !== null && counts.chunks > 0) {
      state = "ready";
    } else {
      state = "not_ready";
    }

    return {
      state,
      issues,
      dataDir: resolved.dataDir,
      indexVersion: manifest?.indexVersion ?? null,
      counts,
      configuration: {
        language: resolved.language,
        embedding: { model: resolved.embedding.model },
        chunkingHash: this.deps.chunkingHash,
        lexical: { backend: "fts5_word_bm25", tokenizer: "porter unicode61" },
        vectorStore: {
          name: vectorStore.name,
          collection: vectorStore.collection,
        },
      },
      vectorStore: vectorStatus,
      manifest,
    };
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
      if (db.open) db.close();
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
  const resolved = resolveConfig(config, process.env, deps, queueOverrides);
  const language = loadLanguageResource(resolved.language);
  const instanceLock = new RagInstanceLock(resolved.dataDir);
  await instanceLock.acquire(`rag:${process.pid}`);
  let db: Db | null = null;
  let createdParser: Parser | null = null;
  let createdVectorStore: VectorStore | null = null;
  let embedder: EmbeddingClient | null = null;
  let rerank: RerankClient | null = null;
  try {
    db = openDatabase(path.join(resolved.dataDir, "ayaka.sqlite3"));
    const store = new EvidenceStore(db);
    const artifacts = new ArtifactStore(resolved.dataDir);

    let parser: Parser;
    if (resolved.parser !== null) {
      parser = resolved.parser;
    } else {
      if (resolved.mineru === null) {
        throw new ConfigError("mineru.baseUrl is required when using the default parser", {
          code: "invalid_config",
        });
      }
      parser = new MinerUAdapter(resolved.mineru, {
        genericTitlePrefixes: language.genericTitlePrefixes,
      });
      createdParser = parser;
    }

    let vectorStore: VectorStore;
    if (resolved.vectorStore !== null) {
      vectorStore = resolved.vectorStore;
    } else {
      if (resolved.qdrant === null) {
        throw new ConfigError("qdrant.url is required when using the default vector store", {
          code: "invalid_config",
        });
      }
      vectorStore = new QdrantVectorStore(resolved.qdrant);
      createdVectorStore = vectorStore;
    }

    embedder = new EmbeddingClient(resolved.embedding);
    rerank = resolved.rerank === null ? null : new RerankClient(resolved.rerank);
    const lexical = new LexicalIndex(db, { stopwords: language.stopwords });
    const chunkingHash = getChunkingHash(language);
    const engine = new IngestionEngine({
      store,
      artifacts,
      parser,
      embedder,
      vectorStore,
      embeddingModel: resolved.embedding.model,
      embeddingNormalize: resolved.embedding.normalize,
      embeddingMaxInputChars: resolved.embedding.maxInputChars,
      embeddingQueryPrefix: resolved.embedding.queryPrefix,
      embeddingDocumentPrefix: resolved.embedding.documentPrefix,
      parseConcurrency: resolved.ingest.parseConcurrency,
      embedBatchSize: resolved.embedding.batchSize,
      upsertBatchSize: resolved.ingest.upsertBatchSize,
      languageResource: language,
      chunkingHash,
    });
    const pipeline = new RetrievalPipeline({
      store,
      lexical,
      vectorStore,
      embedder,
      embeddingModel: resolved.embedding.model,
      embeddingNormalize: resolved.embedding.normalize,
      embeddingMaxInputChars: resolved.embedding.maxInputChars,
      embeddingQueryPrefix: resolved.embedding.queryPrefix,
      embeddingDocumentPrefix: resolved.embedding.documentPrefix,
      chunkingHash,
      defaultTopK: resolved.retrieval.topK,
      defaultMaxContextChars: resolved.retrieval.maxContextChars,
      rerankClient: rerank,
      rerankEnabled: resolved.retrieval.rerank,
      languageResource: language,
    });
    const queue = new SqliteQueueBackend({ db, queueConfig: resolved.queue, engine });

    return createRagInstance({
      resolved,
      chunkingHash,
      db,
      store,
      artifacts,
      parser,
      vectorStore,
      embedder,
      rerank,
      lexical,
      engine,
      pipeline,
      queue,
      instanceLock,
    });
  } catch (error) {
    const attempt = async (action: () => Promise<void> | void): Promise<void> => {
      try {
        await action();
      } catch {
        // Preserve the original construction failure.
      }
    };
    const ownedParser = createdParser;
    const ownedVectorStore = createdVectorStore;
    const createdEmbedder = embedder;
    const createdRerank = rerank;
    if (ownedParser !== null) await attempt(() => ownedParser.close());
    if (ownedVectorStore !== null) await attempt(() => ownedVectorStore.close());
    if (createdEmbedder !== null) await attempt(() => createdEmbedder.close());
    if (createdRerank !== null) await attempt(() => createdRerank.close());
    await attempt(() => {
      if (db?.open) db.close();
    });
    await attempt(() => instanceLock.release());
    throw error;
  }
}

export async function openRagInternal(
  config: RagConfig,
  deps?: RagDependencies,
  queueOverrides?: Partial<ResolvedQueueConfig>,
): Promise<Rag> {
  return await openRagInstance(config, deps, queueOverrides);
}
