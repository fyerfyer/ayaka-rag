import { prepareLexicalText } from "../text/lexical-tokens.js";
import { normalizeEmbeddingText } from "../text/normalize.js";

export const RERANK_METADATA_COVERAGE_THRESHOLD = 0.4;

export interface RerankContextInput {
  documentTitle?: string;
  documentFilename?: string;
  sectionPath: readonly string[];
  content: string;
  maxTextChars: number;
  queryHasExactIdentifiers: boolean;
  queryTokens: readonly string[];
}

export interface RerankContextResult {
  text: string;
  usedDocumentMetadata: boolean;
  bodyCoverage: number;
}

export function queryBodyCoverage(queryTokens: readonly string[], content: string): number {
  const uniqueQueryTokens = [...new Set(queryTokens)];
  if (uniqueQueryTokens.length === 0) return 0;
  const bodyText = prepareLexicalText(content);
  const bodyTokens = new Set(bodyText.length === 0 ? [] : bodyText.split(" "));
  let matched = 0;
  for (const token of uniqueQueryTokens) {
    if (bodyTokens.has(token)) matched += 1;
  }
  return matched / uniqueQueryTokens.length;
}

export function buildRerankCandidateText(input: RerankContextInput): RerankContextResult {
  const bodyCoverage = queryBodyCoverage(input.queryTokens, input.content);
  const usedDocumentMetadata =
    input.queryHasExactIdentifiers || bodyCoverage < RERANK_METADATA_COVERAGE_THRESHOLD;
  if (!usedDocumentMetadata) {
    return {
      text: normalizeEmbeddingText(input.content).slice(0, input.maxTextChars),
      usedDocumentMetadata,
      bodyCoverage,
    };
  }
  const metadataText = normalizeEmbeddingText(
    [input.documentTitle, input.documentFilename, ...input.sectionPath, input.content]
      .filter(Boolean)
      .join("\n"),
  );
  if (metadataText.length <= input.maxTextChars) {
    return { text: metadataText, usedDocumentMetadata, bodyCoverage };
  }
  return {
    text: normalizeEmbeddingText(
      [input.documentTitle, ...input.sectionPath, input.content].filter(Boolean).join("\n"),
    ).slice(0, input.maxTextChars),
    usedDocumentMetadata,
    bodyCoverage,
  };
}
