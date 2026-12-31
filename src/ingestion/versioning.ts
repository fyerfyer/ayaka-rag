import type { Document, UserMetadata } from "../models.js";
import { canonicalJson } from "../storage/sqlite.js";

export interface ResolveIngestTargetInput {
  documentId: string;
  sourceHash: string;
  fingerprint: string;
  expectedNormalizerVersion: string;
  metadata: UserMetadata;
  force: boolean;
  existingByHash: Document | null;
  existingByPath: Document[];
}

export type IngestTargetDecision =
  | { kind: "skip"; documentId: string }
  | { kind: "ingest"; version: number; replaceDocumentIds: string[] };

export function resolveIngestTarget(input: ResolveIngestTargetInput): IngestTargetDecision {
  const { documentId, sourceHash, fingerprint, existingByHash, existingByPath } = input;
  if (existingByHash !== null && existingByPath.length === 0) {
    // Same content at a different path keeps sourceHash dedupe semantics and
    // never relocates the existing document (even with force: true).
    return { kind: "skip", documentId: existingByHash.id };
  }
  const samePathDocument =
    existingByPath.find((document) => document.sourceHash === sourceHash) ?? null;
  if (
    existingByHash !== null &&
    samePathDocument !== null &&
    existingByPath.length === 1 &&
    input.force !== true &&
    existingByHash.parserFingerprint === fingerprint &&
    existingByHash.normalizerVersion === input.expectedNormalizerVersion &&
    canonicalJson(existingByHash.userMetadata) === canonicalJson(input.metadata)
  ) {
    return { kind: "skip", documentId: existingByHash.id };
  }
  const maxPathVersion = existingByPath.reduce(
    (max, document) => Math.max(max, document.version),
    0,
  );
  if (samePathDocument !== null) {
    // Same path + same content (force / fingerprint / normalizer change or legacy
    // duplicate cleanup): keep the version family high-water mark.
    return {
      kind: "ingest",
      version: maxPathVersion,
      replaceDocumentIds: existingByPath
        .filter((document) => document.id !== documentId)
        .map((document) => document.id),
    };
  }
  if (existingByPath.length > 0) {
    // Same path + changed content (including legacy v2 duplicate source_path rows):
    // replace all existing path documents with one new version.
    return {
      kind: "ingest",
      version: maxPathVersion + 1,
      replaceDocumentIds: existingByPath
        .filter((document) => document.id !== documentId)
        .map((document) => document.id),
    };
  }
  return { kind: "ingest", version: 1, replaceDocumentIds: [] };
}
