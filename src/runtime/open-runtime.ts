import path from "node:path";
import type { Parser, VectorStore } from "../adapters.js";
import { type ResolvedConfig, type ResolvedQueueConfig, resolveConfig } from "../config/index.js";
import type { RagConfig, RagDependencies } from "../contracts/config.js";
import { ConfigError } from "../errors.js";
import { getChunkingHash } from "../indexing/chunking/index.js";
import { EmbeddingClient } from "../indexing/embeddings.js";
import { LexicalIndex } from "../indexing/lexical.js";
import { QdrantVectorStore } from "../indexing/vectorstores/qdrant/index.js";
import { IngestionEngine } from "../ingestion/engine.js";
import { MinerUAdapter } from "../ingestion/parsers/mineru/index.js";
import { SqliteQueueBackend } from "../queue/sqlite/index.js";
import { loadLanguageResource } from "../resources.js";
import { RetrievalPipeline } from "../retrieval/pipeline.js";
import { RerankClient } from "../retrieval/rerank.js";
import { ArtifactStore } from "../storage/artifacts.js";
import { EvidenceStore } from "../storage/evidence/index.js";
import { RagInstanceLock } from "../storage/instance-lock.js";
import { closeDatabase, type Db, openDatabase } from "../storage/sqlite.js";

export interface RagRuntime {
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

export async function openRagRuntime(
  config: RagConfig,
  deps?: RagDependencies,
  queueOverrides?: Partial<ResolvedQueueConfig>,
): Promise<RagRuntime> {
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

    return {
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
    };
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
      if (db?.open) closeDatabase(db);
    });
    await attempt(() => instanceLock.release());
    throw error;
  }
}
