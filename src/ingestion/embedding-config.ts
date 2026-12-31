import { EMBEDDING_DEFAULTS } from "../config/index.js";

export interface EmbeddingConfigOptions {
  embeddingModel: string;
  embeddingNormalize: boolean;
  embeddingMaxInputChars?: number;
  embeddingQueryPrefix?: string;
  embeddingDocumentPrefix?: string;
}

export interface EmbeddingManifestSummary {
  model: string;
  normalize: boolean;
  dimension: number;
  maxInputChars: number;
  queryPrefix: string;
  documentPrefix: string;
}

export interface EmbeddingCompatibilitySummary {
  embeddingModel: string;
  embeddingNormalize: boolean;
  embeddingMaxInputChars: number;
  embeddingQueryPrefix: string;
  embeddingDocumentPrefix: string;
}

export function embeddingManifest(
  options: EmbeddingConfigOptions,
  dimension: number,
): EmbeddingManifestSummary {
  return {
    model: options.embeddingModel,
    normalize: options.embeddingNormalize,
    dimension,
    maxInputChars: options.embeddingMaxInputChars ?? EMBEDDING_DEFAULTS.maxInputChars,
    queryPrefix: options.embeddingQueryPrefix ?? EMBEDDING_DEFAULTS.queryPrefix,
    documentPrefix: options.embeddingDocumentPrefix ?? EMBEDDING_DEFAULTS.documentPrefix,
  };
}

export function embeddingCompatibilityInput(
  options: EmbeddingConfigOptions,
): EmbeddingCompatibilitySummary {
  return {
    embeddingModel: options.embeddingModel,
    embeddingNormalize: options.embeddingNormalize,
    embeddingMaxInputChars: options.embeddingMaxInputChars ?? EMBEDDING_DEFAULTS.maxInputChars,
    embeddingQueryPrefix: options.embeddingQueryPrefix ?? EMBEDDING_DEFAULTS.queryPrefix,
    embeddingDocumentPrefix: options.embeddingDocumentPrefix ?? EMBEDDING_DEFAULTS.documentPrefix,
  };
}
