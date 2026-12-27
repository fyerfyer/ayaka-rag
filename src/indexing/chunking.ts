import {
  type Block,
  type Chunk,
  makeChunkContentHash,
  makeChunkId,
  stableHashWithLength,
} from "../models.js";
import { canonicalJson } from "../storage/sqlite.js";

export const CHUNKING_CONFIG = {
  strategy: "section_max",
  maxChars: 1800,
  maxEmbeddingChars: 12000,
} as const;

export function getChunkingHash(): string {
  return stableHashWithLength(32, canonicalJson(CHUNKING_CONFIG));
}

interface ChunkBlocksInput {
  documentId: string;
  blocks: Block[];
  documentTitle?: string;
  maxChars?: number;
  maxEmbeddingChars?: number;
}

const CHUNKABLE_TYPES = new Set([
  "title",
  "heading",
  "text",
  "list",
  "code",
  "footnote",
  "formula",
]);

const SPLITTABLE_TYPES = new Set(["text", "list", "code", "footnote"]);

const SENTENCE_SEGMENTER = new Intl.Segmenter(undefined, { granularity: "sentence" });

function sameSectionPath(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  for (let index = 0; index < a.length; index += 1) {
    if (a[index] !== b[index]) return false;
  }
  return true;
}

function splitTextBySentence(text: string, maxChars: number): string[] {
  const pieces: string[] = [];
  for (const { segment } of SENTENCE_SEGMENTER.segment(text)) {
    if (segment.length <= maxChars) {
      pieces.push(segment);
    } else {
      for (let offset = 0; offset < segment.length; offset += maxChars) {
        pieces.push(segment.slice(offset, offset + maxChars));
      }
    }
  }

  const packed: string[] = [];
  let current = "";
  for (const piece of pieces) {
    if (current.length === 0) {
      current = piece;
    } else if (current.length + piece.length <= maxChars) {
      current += piece;
    } else {
      packed.push(current);
      current = piece;
    }
  }
  if (current.length > 0) packed.push(current);

  return packed.map((chunkText) => chunkText.trim()).filter((chunkText) => chunkText.length > 0);
}

export function chunkBlocks(input: ChunkBlocksInput): Chunk[] {
  const maxChars = input.maxChars ?? CHUNKING_CONFIG.maxChars;
  const maxEmbeddingChars = input.maxEmbeddingChars ?? CHUNKING_CONFIG.maxEmbeddingChars;
  if (!Number.isInteger(maxChars) || maxChars < 1) {
    throw new RangeError("maxChars must be a positive integer");
  }
  if (!Number.isInteger(maxEmbeddingChars) || maxEmbeddingChars < 1) {
    throw new RangeError("maxEmbeddingChars must be a positive integer");
  }

  const chunks: Chunk[] = [];

  const emitChunk = (groupBlocks: Block[], metadata: Record<string, unknown>): void => {
    const text = groupBlocks
      .map((block) => block.text)
      .filter((blockText) => blockText.length > 0)
      .join("\n\n")
      .trim();
    if (!text) return;

    const sectionPath = [...(groupBlocks[0]?.sectionPath ?? [])];
    let pageStart = Number.POSITIVE_INFINITY;
    let pageEnd = Number.NEGATIVE_INFINITY;
    for (const block of groupBlocks) {
      pageStart = Math.min(pageStart, block.pageIndex);
      pageEnd = Math.max(pageEnd, block.pageIndex);
    }

    const context = [input.documentTitle ?? "", ...sectionPath].filter(Boolean).join(" | ");
    const fullEmbeddingText = context ? `${context}\n${text}` : text;
    const embeddingText = fullEmbeddingText.slice(0, maxEmbeddingChars);
    const chunkIndex = chunks.length;

    chunks.push({
      id: makeChunkId(input.documentId, chunkIndex),
      documentId: input.documentId,
      chunkIndex,
      text,
      embeddingText,
      pageStart,
      pageEnd,
      sectionPath,
      blockIds: groupBlocks.map((block) => block.id),
      chunkType: "text",
      contentHash: makeChunkContentHash(text),
      tableId: null,
      cellIds: [],
      rowIndex: null,
      headerPath: [],
      unit: "",
      metadata,
    });
  };

  const sortedBlocks = [...input.blocks].sort(
    (a, b) => a.pageIndex - b.pageIndex || a.orderIndex - b.orderIndex,
  );

  const eligibleBlocks = sortedBlocks.filter(
    (block) => CHUNKABLE_TYPES.has(block.type) && block.text.trim().length > 0,
  );

  let currentGroup: Block[] = [];
  const flush = () => {
    if (currentGroup.length === 0) return;
    emitChunk(currentGroup, {});
    currentGroup = [];
  };

  for (const block of eligibleBlocks) {
    if (SPLITTABLE_TYPES.has(block.type) && block.text.length > maxChars) {
      flush();
      const pieces = splitTextBySentence(block.text, maxChars);
      for (const piece of pieces) {
        emitChunk([{ ...block, text: piece }], { split: true });
      }
      continue;
    }

    if (
      currentGroup.length > 0 &&
      !sameSectionPath(currentGroup[0]?.sectionPath ?? [], block.sectionPath)
    ) {
      flush();
    }

    if (currentGroup.length > 0) {
      const candidateText = [...currentGroup.map((item) => item.text), block.text]
        .filter((blockText) => blockText.length > 0)
        .join("\n\n")
        .trim();
      if (candidateText.length > maxChars) flush();
    }

    currentGroup.push(block);
  }

  flush();
  return chunks;
}
