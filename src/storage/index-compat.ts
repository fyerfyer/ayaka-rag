import { EMBEDDING_DEFAULTS } from "../config/defaults.js";
import { IndexNotReadyError } from "../errors.js";
import type { IndexManifest, IndexProjectionInfo } from "../models.js";
import {
  canonicalJson,
  LEXICAL_BACKEND,
  LEXICAL_BM25_B,
  LEXICAL_BM25_K1,
  LEXICAL_TOKENIZER,
} from "./sqlite.js";

interface IndexCompatibilityInput {
  embeddingModel: string;
  embeddingNormalize: boolean;
  embeddingMaxInputChars: number;
  embeddingQueryPrefix: string;
  embeddingDocumentPrefix: string;
  embeddingDimension?: number;
  requirePositiveDimension?: boolean;
  chunkingHash: string;
  projectionVersion: string;
  projections?: IndexProjectionInfo;
  vectorStore: { name: string; collection: string | null };
}

interface IndexCompatibilityIssue {
  code: "index_stale";
  message: string;
}

export function indexCompatibilityIssues(
  manifest: IndexManifest,
  input: IndexCompatibilityInput,
): IndexCompatibilityIssue[] {
  const issues: IndexCompatibilityIssue[] = [];
  if (manifest.embedding.model !== input.embeddingModel) {
    issues.push({
      code: "index_stale",
      message: `embedding model ${input.embeddingModel} does not match manifest model ${manifest.embedding.model}`,
    });
  }
  if (manifest.embedding.normalize !== input.embeddingNormalize) {
    issues.push({
      code: "index_stale",
      message: `embedding normalize ${input.embeddingNormalize} does not match manifest normalize ${manifest.embedding.normalize}`,
    });
  }
  const manifestMaxInputChars =
    manifest.embedding.maxInputChars ?? EMBEDDING_DEFAULTS.maxInputChars;
  if (manifestMaxInputChars !== input.embeddingMaxInputChars) {
    issues.push({
      code: "index_stale",
      message: `embedding maxInputChars ${input.embeddingMaxInputChars} does not match manifest maxInputChars ${manifestMaxInputChars}`,
    });
  }
  const manifestQueryPrefix = manifest.embedding.queryPrefix ?? "";
  if (manifestQueryPrefix !== input.embeddingQueryPrefix) {
    issues.push({
      code: "index_stale",
      message: `embedding queryPrefix ${JSON.stringify(input.embeddingQueryPrefix)} does not match manifest queryPrefix ${JSON.stringify(manifestQueryPrefix)}`,
    });
  }
  const manifestDocumentPrefix = manifest.embedding.documentPrefix ?? "";
  if (manifestDocumentPrefix !== input.embeddingDocumentPrefix) {
    issues.push({
      code: "index_stale",
      message: `embedding documentPrefix ${JSON.stringify(input.embeddingDocumentPrefix)} does not match manifest documentPrefix ${JSON.stringify(manifestDocumentPrefix)}`,
    });
  }
  if (input.requirePositiveDimension === true && manifest.embedding.dimension <= 0) {
    issues.push({
      code: "index_stale",
      message: "manifest embedding dimension is invalid",
    });
  } else if (
    input.embeddingDimension !== undefined &&
    manifest.embedding.dimension !== input.embeddingDimension
  ) {
    issues.push({
      code: "index_stale",
      message: `embedding dimension ${input.embeddingDimension} does not match manifest dimension ${manifest.embedding.dimension}`,
    });
  }
  if (
    manifest.vectorStore.name !== input.vectorStore.name ||
    manifest.vectorStore.collection !== input.vectorStore.collection
  ) {
    issues.push({
      code: "index_stale",
      message: `vector store ${input.vectorStore.name}/${input.vectorStore.collection ?? "<none>"} does not match manifest ${manifest.vectorStore.name}/${manifest.vectorStore.collection ?? "<none>"}`,
    });
  }
  if (manifest.chunkingHash !== input.chunkingHash) {
    issues.push({
      code: "index_stale",
      message: `chunking hash ${input.chunkingHash} does not match manifest chunking hash ${manifest.chunkingHash}`,
    });
  }
  if (manifest.projections === undefined) {
    issues.push({
      code: "index_stale",
      message: "manifest projections metadata is missing; re-ingest documents to rebuild the index",
    });
  } else if (manifest.projections.version !== input.projectionVersion) {
    issues.push({
      code: "index_stale",
      message: `projection version ${input.projectionVersion} does not match manifest projection version ${manifest.projections.version}`,
    });
  } else if (
    input.projections !== undefined &&
    canonicalJson(manifest.projections) !== canonicalJson(input.projections)
  ) {
    issues.push({
      code: "index_stale",
      message: "manifest projections configuration does not match this runtime",
    });
  }
  if (
    manifest.lexical.backend !== LEXICAL_BACKEND ||
    manifest.lexical.tokenizer !== LEXICAL_TOKENIZER ||
    Math.abs(manifest.lexical.k1 - LEXICAL_BM25_K1) > 1e-9 ||
    Math.abs(manifest.lexical.b - LEXICAL_BM25_B) > 1e-9
  ) {
    issues.push({
      code: "index_stale",
      message: "manifest lexical configuration is incompatible with this runtime",
    });
  }
  return issues;
}

export function assertIndexCompatible(
  manifest: IndexManifest,
  input: IndexCompatibilityInput,
): void {
  const first = indexCompatibilityIssues(manifest, input)[0];
  if (first !== undefined) {
    throw new IndexNotReadyError(first.message, { code: first.code });
  }
}
