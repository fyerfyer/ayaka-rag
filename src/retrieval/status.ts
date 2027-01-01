import type { VectorStore } from "../adapters.js";
import { PROJECTION_CONFIG, PROJECTION_VERSION } from "../config/defaults.js";
import type { LanguageCode } from "../contracts/config.js";
import type { KBStatus, KBStatusIssue, KBStatusIssueCode } from "../contracts/status.js";
import type { LexicalIndex } from "../indexing/lexical.js";
import { clipText, errorMessage } from "../logging.js";
import type { EvidenceStore } from "../storage/evidence/index.js";
import {
  buildIndexCompatibilityExpectationFromFields,
  indexCompatibilityIssuesFor,
} from "../storage/index-compat.js";

export interface InspectKbStatusInput {
  store: EvidenceStore;
  lexical: LexicalIndex;
  vectorStore: VectorStore;
  chunkingHash: string;
  embedding: {
    model: string;
    normalize: boolean;
    maxInputChars: number;
    queryPrefix: string;
    documentPrefix: string;
  };
  dataDir: string;
  language: LanguageCode;
}

export async function inspectKbStatus(input: InspectKbStatusInput): Promise<KBStatus> {
  const { store, lexical, vectorStore, chunkingHash, embedding, dataDir, language } = input;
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
      const hashes = store.canonicalHashes();
      if (hashes.corpusHash !== manifest.corpusHash) {
        addIssue(
          "index_stale",
          `corpus hash ${hashes.corpusHash} does not match manifest corpus hash ${manifest.corpusHash}`,
        );
      }
      if (hashes.chunkHash !== manifest.chunkHash) {
        addIssue(
          "index_stale",
          `chunk hash ${hashes.chunkHash} does not match manifest chunk hash ${manifest.chunkHash}`,
        );
      }
      if (hashes.denseTextHash !== manifest.denseTextHash) {
        addIssue(
          "index_stale",
          `dense text hash ${hashes.denseTextHash} does not match manifest dense text hash ${manifest.denseTextHash}`,
        );
      }
      const expectation = buildIndexCompatibilityExpectationFromFields({
        embedding,
        chunkingHash,
        projectionVersion: PROJECTION_VERSION,
        projections: PROJECTION_CONFIG,
        vectorStore: { name: vectorStore.name, collection: vectorStore.collection },
        requirePositiveDimension: counts.chunks > 0,
      });
      for (const issue of indexCompatibilityIssuesFor(manifest, expectation)) {
        addIssue(issue.code, issue.message);
      }
      const projectionIssue = lexical.projectionIssue({ chunkHash: hashes.chunkHash });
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
    dataDir,
    indexVersion: manifest?.indexVersion ?? null,
    builtAt: manifest?.builtAt ?? null,
    counts,
    configuration: {
      language,
      embedding: {
        model: embedding.model,
        dimension: manifest?.embedding.dimension ?? null,
        normalize: embedding.normalize,
        maxInputChars: embedding.maxInputChars,
        queryPrefix: embedding.queryPrefix,
        documentPrefix: embedding.documentPrefix,
      },
      chunkingHash,
      lexical: { backend: "fts5_word_bm25", tokenizer: "porter unicode61" },
      vectorStore: {
        name: vectorStore.name,
        collection: vectorStore.collection,
      },
    },
    vectorStore: vectorStatus,
  };
}
