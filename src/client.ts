import { mkdirSync } from "node:fs";
import path from "node:path";
import {
  type RagConfig,
  type RagDependencies,
  type ResolvedConfig,
  resolveConfig,
} from "./config.js";
import { AyakaRagError, ConfigError } from "./errors.js";
import { EmbeddingClient } from "./indexing/embeddings.js";
import { LexicalIndex } from "./indexing/lexical.js";
import { QdrantVectorStore } from "./indexing/vectorstores/qdrant.js";
import type { VectorStore } from "./indexing/vectorstores/types.js";
import { getChunkingHash, IngestionEngine } from "./ingestion/engine.js";
import { MinerUAdapter } from "./ingestion/parsers/mineru.js";
import type { Parser } from "./ingestion/parsers/types.js";
import type {
  AddDocumentsOptions,
  IngestReport,
  KBStatus,
  SearchOptions,
  SearchResult,
} from "./models.js";
import { loadLanguageResource } from "./resources.js";
import { RetrievalPipeline } from "./retrieval/pipeline.js";
import { ArtifactStore } from "./storage/artifacts.js";
import { EvidenceStore } from "./storage/evidence-store.js";
import { indexCompatibilityIssues } from "./storage/index-compat.js";
import { type Db, openDatabase } from "./storage/sqlite.js";

interface RagRuntime {
  resolved: ResolvedConfig;
  db: Db;
  store: EvidenceStore;
  artifacts: ArtifactStore;
  parser: Parser;
  vectorStore: VectorStore;
  embedder: EmbeddingClient;
  lexical: LexicalIndex;
  engine: IngestionEngine;
  pipeline: RetrievalPipeline;
}

function clipText(value: string, maxLength = 500): string {
  return value.length > maxLength ? `${value.slice(0, maxLength - 3)}...` : value;
}

function errorMessage(error: unknown): string {
  return clipText(error instanceof Error ? error.message : String(error));
}

export class Rag {
  private readonly deps: RagRuntime;
  private closed = false;
  private closePromise: Promise<void> | null = null;

  private constructor(deps: RagRuntime) {
    this.deps = deps;
  }

  static async open(config: RagConfig, deps?: RagDependencies): Promise<Rag> {
    const resolved = resolveConfig(config, process.env, deps);
    const language = loadLanguageResource(resolved.language);
    mkdirSync(resolved.dataDir, { recursive: true });
    const db = openDatabase(path.join(resolved.dataDir, "ayaka.sqlite3"));
    let createdParser: Parser | null = null;
    let createdVectorStore: VectorStore | null = null;
    let embedder: EmbeddingClient | null = null;
    try {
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
      const lexical = new LexicalIndex(db, { stopwords: language.stopwords });
      const chunkingHash = getChunkingHash();
      const engine = new IngestionEngine({
        store,
        artifacts,
        parser,
        embedder,
        vectorStore,
        embeddingModel: resolved.embedding.model,
        embeddingNormalize: resolved.embedding.normalize,
        parseConcurrency: resolved.ingest.parseConcurrency,
        upsertBatchSize: resolved.ingest.upsertBatchSize,
      });
      const pipeline = new RetrievalPipeline({
        store,
        lexical,
        vectorStore,
        embedder,
        embeddingModel: resolved.embedding.model,
        embeddingNormalize: resolved.embedding.normalize,
        chunkingHash,
        defaultTopK: resolved.retrieval.topK,
        defaultMaxContextChars: resolved.retrieval.maxContextChars,
      });

      return new Rag({
        resolved,
        db,
        store,
        artifacts,
        parser,
        vectorStore,
        embedder,
        lexical,
        engine,
        pipeline,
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
      if (ownedParser !== null) await attempt(() => ownedParser.close());
      if (ownedVectorStore !== null) await attempt(() => ownedVectorStore.close());
      if (createdEmbedder !== null) await attempt(() => createdEmbedder.close());
      await attempt(() => {
        if (db.open) db.close();
      });
      throw error;
    }
  }

  async addDocuments(paths: string | string[], opts?: AddDocumentsOptions): Promise<IngestReport> {
    this.assertOpen();
    return await this.deps.engine.addDocuments(paths, opts);
  }

  async search(query: string, opts?: SearchOptions): Promise<SearchResult> {
    this.assertOpen();
    return await this.deps.pipeline.search(query, opts);
  }

  async status(): Promise<KBStatus> {
    this.assertOpen();
    const { resolved, store, lexical, vectorStore } = this.deps;
    const counts = store.counts();
    const manifest = store.getManifest();
    const localEmpty = counts.documents === 0 && counts.chunks === 0 && manifest === null;
    const issues: string[] = [];

    if (!localEmpty) {
      if (manifest === null) {
        issues.push("index manifest is missing; ingest documents to rebuild the index");
      }
      if (counts.chunks === 0) {
        issues.push("index contains no chunks; ingest documents with text content");
      }
      if (manifest !== null) {
        const corpusHash = store.corpusHash();
        if (corpusHash !== manifest.corpusHash) {
          issues.push(
            `corpus hash ${corpusHash} does not match manifest corpus hash ${manifest.corpusHash}`,
          );
        }
        const chunkHash = store.chunkHash();
        if (chunkHash !== manifest.chunkHash) {
          issues.push(
            `chunk hash ${chunkHash} does not match manifest chunk hash ${manifest.chunkHash}`,
          );
        }
        const denseTextHash = store.denseTextHash();
        if (denseTextHash !== manifest.denseTextHash) {
          issues.push(
            `dense text hash ${denseTextHash} does not match manifest dense text hash ${manifest.denseTextHash}`,
          );
        }
        for (const issue of indexCompatibilityIssues(manifest, {
          embeddingModel: resolved.embedding.model,
          embeddingNormalize: resolved.embedding.normalize,
          requirePositiveDimension: counts.chunks > 0,
          chunkingHash: getChunkingHash(),
          vectorStore: { name: vectorStore.name, collection: vectorStore.collection },
        })) {
          issues.push(issue.message);
        }
        const projectionIssue = lexical.projectionIssue();
        if (projectionIssue !== null) {
          issues.push(`lexical projection is not ready: ${projectionIssue}`);
        }
        if (
          manifest.counts.documents !== counts.documents ||
          manifest.counts.chunks !== counts.chunks
        ) {
          issues.push(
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
        issues.push(
          `vector store count ${vectorCount} does not match chunk count ${counts.chunks}`,
        );
      }
    } catch (error) {
      const message = errorMessage(error);
      vectorStatus = { count: null, matchesChunks: null, error: message };
      issues.push(`vector store unavailable: ${message}`);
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
        chunkingHash: getChunkingHash(),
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

  private async performClose(): Promise<void> {
    const { parser, vectorStore, embedder, db } = this.deps;
    let firstError: unknown;
    const attempt = async (action: () => Promise<void> | void): Promise<void> => {
      try {
        await action();
      } catch (error) {
        if (firstError === undefined) firstError = error;
      }
    };
    await attempt(() => parser.close());
    await attempt(() => vectorStore.close());
    await attempt(() => embedder.close());
    await attempt(() => {
      if (db.open) db.close();
    });
    if (firstError !== undefined) throw firstError;
  }

  private assertOpen(): void {
    if (this.closed) {
      throw new AyakaRagError("Rag instance is closed", { code: "closed" });
    }
  }
}
