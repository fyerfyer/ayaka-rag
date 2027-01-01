import type { Block } from "../../adapters.js";
import { CHUNKING_CONFIG } from "../../config/index.js";
import type { LanguageCode } from "../../contracts/config.js";
import type { Chunk } from "../../domain/chunks.js";
import { makeChunkContentHash, makeChunkId } from "../../domain/ids.js";
import { makeEmbeddingText } from "./embedding-text.js";
import { splitTextBySentence } from "./split.js";

export interface ChunkBlocksInput {
  documentId: string;
  blocks: Block[];
  documentTitle?: string;
  documentFilename?: string;
  documentSourcePath?: string;
  maxChars?: number;
  maxEmbeddingChars?: number;
  language?: LanguageCode;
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

const HEADING_BLOCK_TYPES = new Set(["title", "heading"]);

function isHeadingBlock(block: Block): boolean {
  return HEADING_BLOCK_TYPES.has(block.type);
}

function sameSectionPath(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  for (let index = 0; index < a.length; index += 1) {
    if (a[index] !== b[index]) return false;
  }
  return true;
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
  const language = input.language ?? "en";

  const emitChunk = (groupBlocks: Block[], metadata: Record<string, unknown>): void => {
    const text = groupBlocks
      .map((block) => block.text)
      .filter((blockText) => blockText.length > 0)
      .join("\n\n")
      .trim();
    if (!text || groupBlocks.every(isHeadingBlock)) return;

    const sectionPath = [...(groupBlocks[0]?.sectionPath ?? [])];
    let pageStart = Number.POSITIVE_INFINITY;
    let pageEnd = Number.NEGATIVE_INFINITY;
    for (const block of groupBlocks) {
      pageStart = Math.min(pageStart, block.pageIndex);
      pageEnd = Math.max(pageEnd, block.pageIndex);
    }

    const embeddingText = makeEmbeddingText(
      input.documentTitle,
      input.documentFilename,
      input.documentSourcePath,
      sectionPath,
      text,
      maxEmbeddingChars,
    );
    const chunkIndex = chunks.length;
    const chunkMetadata = groupBlocks.some((block) => block.metadata.tableFallback === true)
      ? { ...metadata, tableFallback: true }
      : metadata;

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
      metadata: chunkMetadata,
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
      if (
        currentGroup.length > 0 &&
        currentGroup.every(isHeadingBlock) &&
        sameSectionPath(currentGroup[0]?.sectionPath ?? [], block.sectionPath)
      ) {
        const prefixBlocks = currentGroup;
        currentGroup = [];
        const prefixText = prefixBlocks
          .map((item) => item.text)
          .filter((blockText) => blockText.length > 0)
          .join("\n\n")
          .trim();
        const firstBudget = maxChars - prefixText.length - 2;
        if (firstBudget >= 1) {
          const pieces = splitTextBySentence(block.text, maxChars, language, firstBudget);
          const firstPiece = pieces[0];
          if (firstPiece !== undefined && prefixText.length + 2 + firstPiece.length <= maxChars) {
            for (const [index, piece] of pieces.entries()) {
              emitChunk(
                index === 0
                  ? [...prefixBlocks, { ...block, text: piece }]
                  : [{ ...block, text: piece }],
                { split: true },
              );
            }
            continue;
          }
        }
      } else {
        flush();
      }
      const pieces = splitTextBySentence(block.text, maxChars, language);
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
