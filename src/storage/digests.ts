import { createHash } from "node:crypto";
import { stableHashWithLength } from "../domain/ids.js";

export const DIGEST_VERSION = "v2" as const;

const ZERO_SUM = "0".repeat(64);
const MODULUS = 1n << 256n;
const MODULUS_MASK = MODULUS - 1n;

const DOCUMENT_CORPUS_DOMAIN = `ayaka-rag:digest:${DIGEST_VERSION}:document-corpus`;
const DOCUMENT_CHUNK_DOMAIN = `ayaka-rag:digest:${DIGEST_VERSION}:document-chunk`;
const DOCUMENT_DENSE_DOMAIN = `ayaka-rag:digest:${DIGEST_VERSION}:document-dense`;
const FINAL_CORPUS_DOMAIN = `ayaka-rag:digest:${DIGEST_VERSION}:corpus`;
const FINAL_CHUNK_DOMAIN = `ayaka-rag:digest:${DIGEST_VERSION}:chunk`;
const FINAL_DENSE_DOMAIN = `ayaka-rag:digest:${DIGEST_VERSION}:dense-text`;

export interface DocumentDigestContribution {
  documentId: string;
  corpusDigest: string;
  chunkDigest: string;
  denseDigest: string;
  chunkCount: number;
}

export interface DigestState {
  corpusSum: string;
  chunkSum: string;
  denseSum: string;
  documentCount: number;
  chunkCount: number;
}

export interface DigestChunkInput {
  id: string;
  contentHash: string;
  embeddingText: string;
}

function updateHashPart(hash: ReturnType<typeof createHash>, value: string): void {
  hash.update(value, "utf8");
  hash.update(Buffer.from([0]));
}

function documentHash(domain: string, parts: readonly string[]): string {
  const hash = createHash("sha256");
  updateHashPart(hash, domain);
  for (const part of parts) {
    updateHashPart(hash, part);
  }
  return hash.digest("hex");
}

function parseSum(value: string, label: string): bigint {
  if (!/^[0-9a-f]{64}$/.test(value)) {
    throw new RangeError(`Invalid ${label}: expected 64 lowercase hex characters`);
  }
  return BigInt(`0x${value}`);
}

function formatSum(value: bigint): string {
  return (value & MODULUS_MASK).toString(16).padStart(64, "0");
}

function addSums(left: string, right: string): string {
  const leftValue = parseSum(left, "digest sum");
  const rightValue = parseSum(right, "digest sum");
  return formatSum(leftValue + rightValue);
}

function subtractSums(left: string, right: string): string {
  const leftValue = parseSum(left, "digest sum");
  const rightValue = parseSum(right, "digest sum");
  return formatSum(leftValue - rightValue);
}

export function emptyDigestState(): DigestState {
  return {
    corpusSum: ZERO_SUM,
    chunkSum: ZERO_SUM,
    denseSum: ZERO_SUM,
    documentCount: 0,
    chunkCount: 0,
  };
}

export function computeDocumentDigestContribution(input: {
  document: { id: string; sourceHash: string };
  chunks: readonly DigestChunkInput[];
}): DocumentDigestContribution {
  const sortedChunks = [...input.chunks].sort((left, right) => {
    if (left.id < right.id) return -1;
    if (left.id > right.id) return 1;
    return 0;
  });
  const sortedChunkParts: string[] = [];
  for (const chunk of sortedChunks) {
    sortedChunkParts.push(chunk.id, chunk.contentHash);
  }
  const denseParts: string[] = [];
  for (const chunk of input.chunks) {
    denseParts.push(chunk.embeddingText);
  }
  const chunkCount = String(input.chunks.length);
  const hasChunks = input.chunks.length > 0;
  return {
    documentId: input.document.id,
    corpusDigest: documentHash(DOCUMENT_CORPUS_DOMAIN, [
      input.document.id,
      input.document.sourceHash,
      chunkCount,
      ...sortedChunkParts,
    ]),
    chunkDigest: hasChunks
      ? documentHash(DOCUMENT_CHUNK_DOMAIN, [chunkCount, ...sortedChunkParts])
      : ZERO_SUM,
    denseDigest: hasChunks
      ? documentHash(DOCUMENT_DENSE_DOMAIN, [chunkCount, ...denseParts])
      : ZERO_SUM,
    chunkCount: input.chunks.length,
  };
}

export function addDigestContribution(
  state: DigestState,
  contribution: DocumentDigestContribution,
): DigestState {
  return {
    corpusSum: addSums(state.corpusSum, contribution.corpusDigest),
    chunkSum: addSums(state.chunkSum, contribution.chunkDigest),
    denseSum: addSums(state.denseSum, contribution.denseDigest),
    documentCount: state.documentCount + 1,
    chunkCount: state.chunkCount + contribution.chunkCount,
  };
}

export function subtractDigestContribution(
  state: DigestState,
  contribution: DocumentDigestContribution,
): DigestState {
  if (state.documentCount < 1 || state.chunkCount < contribution.chunkCount) {
    throw new RangeError("Digest state counts underflow");
  }
  return {
    corpusSum: subtractSums(state.corpusSum, contribution.corpusDigest),
    chunkSum: subtractSums(state.chunkSum, contribution.chunkDigest),
    denseSum: subtractSums(state.denseSum, contribution.denseDigest),
    documentCount: state.documentCount - 1,
    chunkCount: state.chunkCount - contribution.chunkCount,
  };
}

export function finalizeCorpusHash(state: DigestState): string {
  return stableHashWithLength(
    64,
    FINAL_CORPUS_DOMAIN,
    state.corpusSum,
    state.documentCount,
    state.chunkCount,
  );
}

export function finalizeChunkHash(state: DigestState): string {
  return stableHashWithLength(64, FINAL_CHUNK_DOMAIN, state.chunkSum, state.chunkCount);
}

export function finalizeDenseTextHash(state: DigestState): string {
  return stableHashWithLength(64, FINAL_DENSE_DOMAIN, state.denseSum, state.chunkCount);
}
