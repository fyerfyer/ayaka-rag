import type { RetrievedChunk } from "../domain/chunks.js";
import { normalizeTextKey } from "../domain/ids.js";
import { InvalidArgumentError } from "../errors.js";

interface ContextOptions {
  maxChunks?: number;
  maxChars?: number;
}

interface ContextResult {
  context: RetrievedChunk[];
  trace: {
    maxChunks: number;
    maxChars: number;
    admittedChunkIds: string[];
    dropped: Record<string, number>;
    totalChars: number;
    truncated: boolean;
  };
}

const DEFAULT_MAX_CHUNKS = 10;
const DEFAULT_MAX_CHARS = 14_000;

function resolvePositiveInteger(
  value: number | undefined,
  fallback: number,
  label: string,
): number {
  const resolved = value ?? fallback;
  if (!Number.isInteger(resolved) || resolved < 1) {
    throw new InvalidArgumentError(`${label} must be a positive integer`);
  }
  return resolved;
}

function cloneChunk(chunk: RetrievedChunk, text: string, truncated: boolean): RetrievedChunk {
  return {
    ...chunk,
    text,
    pages: [...chunk.pages],
    blockIds: [...chunk.blockIds],
    sectionPath: [...chunk.sectionPath],
    tableIds: [...chunk.tableIds],
    cellIds: [...chunk.cellIds],
    headerPath: [...chunk.headerPath],
    scores:
      chunk.scores.rerank === undefined
        ? { channels: { ...chunk.scores.channels } }
        : { channels: { ...chunk.scores.channels }, rerank: chunk.scores.rerank },
    metadata: truncated ? { ...chunk.metadata, truncated: true } : { ...chunk.metadata },
  };
}

export function buildContext(
  candidates: RetrievedChunk[],
  options?: ContextOptions,
): ContextResult {
  const maxChunks = resolvePositiveInteger(options?.maxChunks, DEFAULT_MAX_CHUNKS, "maxChunks");
  const maxChars = resolvePositiveInteger(options?.maxChars, DEFAULT_MAX_CHARS, "maxChars");

  const context: RetrievedChunk[] = [];
  const dropped: Record<string, number> = {
    empty_text: 0,
    duplicate_chunk: 0,
    duplicate_text: 0,
    chunk_budget: 0,
    char_budget: 0,
  };
  const seenChunkIds = new Set<string>();
  const seenTextKeys = new Set<string>();
  let usedChars = 0;
  let truncated = false;

  for (let index = 0; index < candidates.length; index += 1) {
    const candidate = candidates[index];
    if (candidate === undefined) continue;
    if (candidate.text.trim() === "") {
      dropped.empty_text = (dropped.empty_text ?? 0) + 1;
      continue;
    }
    if (seenChunkIds.has(candidate.chunkId)) {
      dropped.duplicate_chunk = (dropped.duplicate_chunk ?? 0) + 1;
      continue;
    }
    const textKey = normalizeTextKey(candidate.text);
    if (seenTextKeys.has(textKey)) {
      dropped.duplicate_text = (dropped.duplicate_text ?? 0) + 1;
      continue;
    }
    seenChunkIds.add(candidate.chunkId);
    seenTextKeys.add(textKey);

    if (context.length >= maxChunks) {
      dropped.chunk_budget = (dropped.chunk_budget ?? 0) + (candidates.length - index);
      break;
    }

    const remaining = maxChars - usedChars;
    if (candidate.text.length > remaining) {
      if (context.length === 0 && maxChars > 0) {
        const truncatedText = candidate.text.slice(0, maxChars).trimEnd();
        context.push(cloneChunk(candidate, truncatedText, true));
        usedChars += truncatedText.length;
        truncated = true;
        continue;
      }
      dropped.char_budget = (dropped.char_budget ?? 0) + 1;
      continue;
    }

    context.push(cloneChunk(candidate, candidate.text, false));
    usedChars += candidate.text.length;
  }

  return {
    context,
    trace: {
      maxChunks,
      maxChars,
      admittedChunkIds: context.map((chunk) => chunk.chunkId),
      dropped,
      totalChars: usedChars,
      truncated,
    },
  };
}
