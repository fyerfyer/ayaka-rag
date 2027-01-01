import type { VectorStore } from "../adapters.js";
import { EMBEDDING_DEFAULTS, PROJECTION_CONFIG, PROJECTION_VERSION } from "../config/defaults.js";
import type { ResolvedConfig } from "../config/types.js";
import type { KBStatusIssueCode } from "../contracts/status.js";
import type { IndexManifest, IndexProjectionInfo } from "../domain/manifest.js";
import { IndexNotReadyError } from "../errors.js";
import {
  canonicalJson,
  LEXICAL_BACKEND,
  LEXICAL_BM25_B,
  LEXICAL_BM25_K1,
  LEXICAL_TOKENIZER,
} from "./sqlite.js";

export interface IndexCompatibilityExpectation {
  embedding: {
    model: string;
    normalize: boolean;
    maxInputChars: number;
    queryPrefix: string;
    documentPrefix: string;
    dimension?: number;
    requirePositiveDimension?: boolean;
  };
  chunkingHash: string;
  projectionVersion: string;
  projections: IndexProjectionInfo;
  vectorStore: { name: string; collection: string | null };
}

export interface IndexCompatibilityExpectationFieldsInput {
  embedding: {
    model: string;
    normalize: boolean;
    maxInputChars: number;
    queryPrefix: string;
    documentPrefix: string;
  };
  chunkingHash: string;
  projectionVersion: string;
  projections: IndexProjectionInfo;
  vectorStore: { name: string; collection: string | null };
  embeddingDimension?: number;
  requirePositiveDimension?: boolean;
}

export function buildIndexCompatibilityExpectationFromFields(
  input: IndexCompatibilityExpectationFieldsInput,
): IndexCompatibilityExpectation {
  const embedding: IndexCompatibilityExpectation["embedding"] = { ...input.embedding };
  if (input.embeddingDimension !== undefined) embedding.dimension = input.embeddingDimension;
  if (input.requirePositiveDimension !== undefined) {
    embedding.requirePositiveDimension = input.requirePositiveDimension;
  }
  return {
    embedding,
    chunkingHash: input.chunkingHash,
    projectionVersion: input.projectionVersion,
    projections: input.projections,
    vectorStore: input.vectorStore,
  };
}

export function buildIndexCompatibilityExpectation(input: {
  resolved: ResolvedConfig;
  chunkingHash: string;
  vectorStore: VectorStore;
  embeddingDimension?: number;
  requirePositiveDimension?: boolean;
}): IndexCompatibilityExpectation {
  return buildIndexCompatibilityExpectationFromFields({
    embedding: {
      model: input.resolved.embedding.model,
      normalize: input.resolved.embedding.normalize,
      maxInputChars: input.resolved.embedding.maxInputChars,
      queryPrefix: input.resolved.embedding.queryPrefix,
      documentPrefix: input.resolved.embedding.documentPrefix,
    },
    chunkingHash: input.chunkingHash,
    projectionVersion: PROJECTION_VERSION,
    projections: PROJECTION_CONFIG,
    vectorStore: {
      name: input.vectorStore.name,
      collection: input.vectorStore.collection,
    },
    ...(input.embeddingDimension === undefined
      ? {}
      : { embeddingDimension: input.embeddingDimension }),
    ...(input.requirePositiveDimension === undefined
      ? {}
      : { requirePositiveDimension: input.requirePositiveDimension }),
  });
}

interface IndexCompatibilityIssue {
  code: KBStatusIssueCode;
  message: string;
}

export function indexCompatibilityIssuesFor(
  manifest: IndexManifest,
  expectation: IndexCompatibilityExpectation,
): IndexCompatibilityIssue[] {
  const issues: IndexCompatibilityIssue[] = [];
  const { embedding } = expectation;
  if (manifest.embedding.model !== embedding.model) {
    issues.push({
      code: "index_stale",
      message: `embedding model ${embedding.model} does not match manifest model ${manifest.embedding.model}`,
    });
  }
  if (manifest.embedding.normalize !== embedding.normalize) {
    issues.push({
      code: "index_stale",
      message: `embedding normalize ${embedding.normalize} does not match manifest normalize ${manifest.embedding.normalize}`,
    });
  }
  const manifestMaxInputChars =
    manifest.embedding.maxInputChars ?? EMBEDDING_DEFAULTS.maxInputChars;
  if (manifestMaxInputChars !== embedding.maxInputChars) {
    issues.push({
      code: "index_stale",
      message: `embedding maxInputChars ${embedding.maxInputChars} does not match manifest maxInputChars ${manifestMaxInputChars}`,
    });
  }
  const manifestQueryPrefix = manifest.embedding.queryPrefix ?? "";
  if (manifestQueryPrefix !== embedding.queryPrefix) {
    issues.push({
      code: "index_stale",
      message: `embedding queryPrefix ${JSON.stringify(embedding.queryPrefix)} does not match manifest queryPrefix ${JSON.stringify(manifestQueryPrefix)}`,
    });
  }
  const manifestDocumentPrefix = manifest.embedding.documentPrefix ?? "";
  if (manifestDocumentPrefix !== embedding.documentPrefix) {
    issues.push({
      code: "index_stale",
      message: `embedding documentPrefix ${JSON.stringify(embedding.documentPrefix)} does not match manifest documentPrefix ${JSON.stringify(manifestDocumentPrefix)}`,
    });
  }
  if (embedding.requirePositiveDimension === true && manifest.embedding.dimension <= 0) {
    issues.push({
      code: "index_stale",
      message: "manifest embedding dimension is invalid",
    });
  } else if (
    embedding.dimension !== undefined &&
    manifest.embedding.dimension !== embedding.dimension
  ) {
    issues.push({
      code: "index_stale",
      message: `embedding dimension ${embedding.dimension} does not match manifest dimension ${manifest.embedding.dimension}`,
    });
  }
  if (
    manifest.vectorStore.name !== expectation.vectorStore.name ||
    manifest.vectorStore.collection !== expectation.vectorStore.collection
  ) {
    issues.push({
      code: "index_stale",
      message: `vector store ${expectation.vectorStore.name}/${expectation.vectorStore.collection ?? "<none>"} does not match manifest ${manifest.vectorStore.name}/${manifest.vectorStore.collection ?? "<none>"}`,
    });
  }
  if (manifest.chunkingHash !== expectation.chunkingHash) {
    issues.push({
      code: "index_stale",
      message: `chunking hash ${expectation.chunkingHash} does not match manifest chunking hash ${manifest.chunkingHash}`,
    });
  }
  if (manifest.projections === undefined) {
    issues.push({
      code: "index_stale",
      message: "manifest projections metadata is missing; re-ingest documents to rebuild the index",
    });
  } else if (manifest.projections.version !== expectation.projectionVersion) {
    issues.push({
      code: "index_stale",
      message: `projection version ${expectation.projectionVersion} does not match manifest projection version ${manifest.projections.version}`,
    });
  } else if (canonicalJson(manifest.projections) !== canonicalJson(expectation.projections)) {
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

export function assertIndexCompatibleFor(
  manifest: IndexManifest,
  expectation: IndexCompatibilityExpectation,
): void {
  const first = indexCompatibilityIssuesFor(manifest, expectation)[0];
  if (first !== undefined) {
    throw new IndexNotReadyError(first.message, { code: first.code });
  }
}
