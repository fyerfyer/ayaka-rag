import { EMBEDDING_DEFAULTS, PROJECTION_CONFIG, PROJECTION_VERSION } from "../config/index.js";
import { IndexNotReadyError } from "../errors.js";
import type { LexicalIndex } from "../indexing/lexical.js";
import type { VectorStore } from "../indexing/vectorstores/types.js";
import type { IndexManifest } from "../models.js";
import type { EvidenceStore } from "../storage/evidence-store.js";
import { assertIndexCompatible } from "../storage/index-compat.js";

export interface IndexReadinessOptions {
  store: EvidenceStore;
  lexical: LexicalIndex;
  vectorStore: VectorStore;
  embeddingModel: string;
  embeddingNormalize: boolean;
  embeddingMaxInputChars?: number;
  embeddingQueryPrefix?: string;
  embeddingDocumentPrefix?: string;
  chunkingHash: string;
}

export class IndexReadinessGuard {
  private readonly options: IndexReadinessOptions;
  private verifiedIndexVersion: string | null = null;

  constructor(options: IndexReadinessOptions) {
    this.options = options;
  }

  async check(): Promise<IndexManifest> {
    const { store, lexical, vectorStore } = this.options;
    const manifest = store.getManifest();
    if (manifest === null) {
      this.verifiedIndexVersion = null;
      throw new IndexNotReadyError("Index manifest is missing; ingest documents before searching", {
        code: "index_missing",
      });
    }
    if (this.verifiedIndexVersion === manifest.indexVersion) {
      return manifest;
    }
    this.verifiedIndexVersion = null;
    const counts = store.counts();
    if (counts.chunks === 0) {
      throw new IndexNotReadyError("Index contains no chunks; ingest documents before searching", {
        code: "index_missing",
      });
    }
    if (store.corpusHash() !== manifest.corpusHash) {
      throw new IndexNotReadyError(
        "Index corpus hash is stale; re-ingest documents to rebuild the index",
        { code: "index_stale" },
      );
    }
    if (store.chunkHash() !== manifest.chunkHash) {
      throw new IndexNotReadyError(
        "Index chunk hash is stale; re-ingest documents to rebuild the index",
        { code: "index_stale" },
      );
    }
    if (store.denseTextHash() !== manifest.denseTextHash) {
      throw new IndexNotReadyError(
        "Index dense text hash is stale; re-ingest documents to rebuild the index",
        { code: "index_stale" },
      );
    }
    assertIndexCompatible(manifest, {
      embeddingModel: this.options.embeddingModel,
      embeddingNormalize: this.options.embeddingNormalize,
      embeddingMaxInputChars:
        this.options.embeddingMaxInputChars ?? EMBEDDING_DEFAULTS.maxInputChars,
      embeddingQueryPrefix: this.options.embeddingQueryPrefix ?? EMBEDDING_DEFAULTS.queryPrefix,
      embeddingDocumentPrefix:
        this.options.embeddingDocumentPrefix ?? EMBEDDING_DEFAULTS.documentPrefix,
      requirePositiveDimension: true,
      chunkingHash: this.options.chunkingHash,
      projectionVersion: PROJECTION_VERSION,
      projections: PROJECTION_CONFIG,
      vectorStore,
    });
    const projectionIssue = lexical.projectionIssue();
    if (projectionIssue !== null) {
      throw new IndexNotReadyError(`Lexical projection is not ready: ${projectionIssue}`, {
        code: "projection_missing",
      });
    }
    if (
      manifest.counts.documents !== counts.documents ||
      manifest.counts.chunks !== counts.chunks
    ) {
      throw new IndexNotReadyError(
        "Index manifest counts do not match stored canonical counts; rebuild the index",
        { code: "index_stale" },
      );
    }
    const vectorCount = await vectorStore.count();
    if (vectorCount !== counts.chunks) {
      throw new IndexNotReadyError(
        `Vector store count ${vectorCount} does not match chunk count ${counts.chunks}`,
        { code: "vector_count_mismatch" },
      );
    }
    this.verifiedIndexVersion = manifest.indexVersion;
    return manifest;
  }
}
