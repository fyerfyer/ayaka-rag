import { InvalidArgumentError } from "../errors.js";
import {
  type ExactIdentifierMatch,
  extractExactIdentifierMatches,
  type IdentifierCues,
} from "../text/identifiers.js";

interface QueryPlan {
  queryType: "semantic" | "exact_identifier";
  useExactChannel: boolean;
  exactTerms: string[];
  reason: string;
}

interface QueryAnalysisOptions {
  maxExactTerms?: number;
  cues?: IdentifierCues;
}

const DEFAULT_MAX_EXACT_TERMS = 4;

export function analyzeQuery(query: string, options?: QueryAnalysisOptions): QueryPlan {
  if (typeof query !== "string") {
    throw new InvalidArgumentError("query must be a string");
  }
  const trimmed = query.trim();
  if (trimmed.length === 0) {
    throw new InvalidArgumentError("query must not be empty");
  }

  const maxExactTerms = options?.maxExactTerms ?? DEFAULT_MAX_EXACT_TERMS;
  if (!Number.isInteger(maxExactTerms) || maxExactTerms < 1) {
    throw new InvalidArgumentError("maxExactTerms must be a positive integer");
  }

  const allMatches = extractExactIdentifierMatches(trimmed, {
    maxTerms: Number.MAX_SAFE_INTEGER,
    ...(options?.cues === undefined ? {} : { cues: options.cues }),
  });
  const exactTerms = allMatches
    .slice(0, maxExactTerms)
    .map((match: ExactIdentifierMatch) => match.value);
  const hasStrongIdentifier = allMatches.some((match) => match.strong);

  if (hasStrongIdentifier) {
    return {
      queryType: "exact_identifier",
      useExactChannel: true,
      exactTerms,
      reason: "exact_identifier_pattern",
    };
  }
  if (exactTerms.length > 0) {
    return {
      queryType: "exact_identifier",
      useExactChannel: true,
      exactTerms,
      reason: "identifier_cue",
    };
  }
  return {
    queryType: "semantic",
    useExactChannel: false,
    exactTerms: [],
    reason: "default_semantic",
  };
}
