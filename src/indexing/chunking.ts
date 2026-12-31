import { CHUNKING_CONFIG, PROJECTION_CONFIG } from "../config/index.js";
import {
  type Block,
  type Chunk,
  type ImageAsset,
  makeChunkContentHash,
  makeChunkId,
  stableHashWithLength,
  type Table,
  type TableCell,
} from "../models.js";
import { type LanguageCode, loadLanguageResource } from "../resources.js";
import { canonicalJson } from "../storage/sqlite.js";
import { normalizeEmbeddingText, normalizeSearchText } from "../text/normalize.js";
import { bindImages } from "./multimodal.js";
import {
  buildTableProjectionChunks,
  type ChunkDraft,
  DEFAULT_TABLE_PROJECTION_LABELS,
  type TableProjectionConfig,
  type TableProjectionLabels,
} from "./table-projections.js";

interface ChunkingHashInput {
  language: LanguageCode;
  tableProjection?: TableProjectionLabels;
}

type ChunkingHashLanguage = LanguageCode | ChunkingHashInput;

export function getChunkingHash(input?: ChunkingHashLanguage): string {
  const resource: { language: LanguageCode; tableProjection: TableProjectionLabels } =
    input === undefined
      ? { language: "en", tableProjection: DEFAULT_TABLE_PROJECTION_LABELS }
      : typeof input === "string"
        ? loadLanguageResource(input)
        : input.tableProjection === undefined
          ? loadLanguageResource(input.language)
          : { language: input.language, tableProjection: input.tableProjection };
  return stableHashWithLength(
    32,
    canonicalJson({
      language: resource.language,
      text: CHUNKING_CONFIG,
      projections: PROJECTION_CONFIG,
      tableProjection: resource.tableProjection,
      segmentationVersion: SEGMENTATION_SEMANTICS_VERSION,
      embeddingSurfaceVersion: EMBEDDING_SURFACE_VERSION,
    }),
  );
}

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

const SEGMENTATION_SEMANTICS_VERSION = 3;

const EMBEDDING_SURFACE_VERSION = 2;

const SENTENCE_SEGMENTERS = new Map<LanguageCode, Intl.Segmenter>();

function sentenceSegmenter(language: LanguageCode): Intl.Segmenter {
  const cached = SENTENCE_SEGMENTERS.get(language);
  if (cached !== undefined) return cached;
  const segmenter = new Intl.Segmenter(language, { granularity: "sentence" });
  SENTENCE_SEGMENTERS.set(language, segmenter);
  return segmenter;
}

function isHeadingBlock(block: Block): boolean {
  return HEADING_BLOCK_TYPES.has(block.type);
}

function truncateByUtf16Budget(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  let result = "";
  for (const char of text) {
    if (result.length > 0 && result.length + char.length > maxChars) break;
    result += char;
    if (result.length >= maxChars) break;
  }
  return result;
}

function stripFinalExtension(filename: string): string {
  const dotIndex = filename.lastIndexOf(".");
  if (dotIndex <= 0) return filename;
  return filename.slice(0, dotIndex);
}

function buildBodySurfaceKeys(text: string): Set<string> {
  const keys = new Set<string>();
  for (const line of normalizeEmbeddingText(text).split("\n")) {
    const trimmedLine = line.trim();
    if (!trimmedLine) continue;
    const lineKey = normalizeSearchText(trimmedLine);
    if (lineKey) keys.add(lineKey);
    for (const segment of trimmedLine.split(/\s+\|\s+/)) {
      const segmentKey = normalizeSearchText(segment);
      if (segmentKey) keys.add(segmentKey);
    }
  }
  return keys;
}

function buildEmbeddingContextParts(
  documentTitle: string | undefined,
  documentFilename: string | undefined,
  documentSourcePath: string | undefined,
  sectionPath: readonly string[],
  text: string,
): string[] {
  const parts: string[] = [];
  const seen = new Set<string>();
  const bodyKeys = buildBodySurfaceKeys(text);
  const push = (value: string | undefined): void => {
    const trimmed = value?.trim() ?? "";
    if (!trimmed) return;
    const searchKey = normalizeSearchText(trimmed);
    if (!searchKey || seen.has(searchKey) || bodyKeys.has(searchKey)) return;
    seen.add(searchKey);
    parts.push(trimmed);
  };
  push(documentTitle);
  if (documentFilename !== undefined && documentFilename.trim().length > 0) {
    push(stripFinalExtension(documentFilename.trim()));
  }
  push(documentSourcePath);
  for (const section of sectionPath) push(section);
  return parts;
}

function sameSectionPath(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  for (let index = 0; index < a.length; index += 1) {
    if (a[index] !== b[index]) return false;
  }
  return true;
}

function splitTextBySentence(
  text: string,
  maxChars: number,
  language: LanguageCode,
  firstMaxChars: number = maxChars,
): string[] {
  const packed: string[] = [];
  let current = "";
  let isFirstChunk = true;
  const currentBudget = (): number => (isFirstChunk ? firstMaxChars : maxChars);
  const flush = (): void => {
    const trimmed = current.trim();
    if (trimmed.length > 0) {
      packed.push(trimmed);
      isFirstChunk = false;
    }
    current = "";
  };
  const appendSegment = (segment: string): void => {
    let remaining = segment;
    while (remaining.length > 0) {
      const budget = currentBudget();
      if (current.length > 0 && current.length + remaining.length > budget) {
        flush();
      }
      if (remaining.length <= currentBudget()) {
        current += remaining;
        return;
      }
      const prefix = truncateByUtf16Budget(remaining, currentBudget());
      if (prefix.length === 0) return;
      current += prefix;
      flush();
      remaining = remaining.slice(prefix.length);
    }
  };
  for (const { segment } of sentenceSegmenter(language).segment(text)) {
    if (current.trim().length === 0 && segment.trim().length === 0) continue;
    appendSegment(segment);
  }
  if (current.length > 0) {
    const trimmed = current.trim();
    if (trimmed.length > 0) packed.push(trimmed);
  }
  return packed;
}

function makeEmbeddingText(
  documentTitle: string | undefined,
  documentFilename: string | undefined,
  documentSourcePath: string | undefined,
  sectionPath: readonly string[],
  text: string,
  maxEmbeddingChars: number,
): string {
  const context = buildEmbeddingContextParts(
    documentTitle,
    documentFilename,
    documentSourcePath,
    sectionPath,
    text,
  ).join(" | ");
  const fullEmbeddingText = context ? `${context}\n${text}` : text;
  return truncateByUtf16Budget(normalizeEmbeddingText(fullEmbeddingText), maxEmbeddingChars);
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

export interface BuildDocumentChunksInput {
  documentId: string;
  blocks: Block[];
  tables: Table[];
  cells: TableCell[];
  documentTitle?: string;
  documentFilename?: string;
  documentSourcePath?: string;
  imageAssets?: readonly ImageAsset[];
  maxChars?: number;
  maxEmbeddingChars?: number;
  tableProjectionLabels?: TableProjectionLabels;
  language?: LanguageCode;
}

function finalizeChunk(
  documentId: string,
  chunkIndex: number,
  draft: ChunkDraft,
  documentTitle: string | undefined,
  documentFilename: string | undefined,
  documentSourcePath: string | undefined,
  maxEmbeddingChars: number,
): Chunk {
  const sectionPath = [...draft.sectionPath];
  return {
    id: makeChunkId(documentId, chunkIndex),
    documentId,
    chunkIndex,
    text: draft.text,
    embeddingText: makeEmbeddingText(
      documentTitle,
      documentFilename,
      documentSourcePath,
      sectionPath,
      draft.text,
      maxEmbeddingChars,
    ),
    pageStart: draft.pageStart,
    pageEnd: draft.pageEnd,
    sectionPath,
    blockIds: [...draft.blockIds],
    chunkType: draft.chunkType,
    contentHash: makeChunkContentHash(draft.text),
    tableId: draft.tableId,
    cellIds: [...draft.cellIds],
    rowIndex: draft.rowIndex,
    headerPath: [...draft.headerPath],
    unit: draft.unit,
    metadata: draft.metadata,
  };
}

export function buildDocumentChunks(input: BuildDocumentChunksInput): Chunk[] {
  const maxChars = input.maxChars ?? CHUNKING_CONFIG.maxChars;
  const maxEmbeddingChars = input.maxEmbeddingChars ?? CHUNKING_CONFIG.maxEmbeddingChars;
  const canonicalTableBlockIds = new Set(input.tables.map((table) => table.blockId));
  const chunkInputBlocks = input.blocks.map((block) => {
    if (
      block.type !== "table" ||
      canonicalTableBlockIds.has(block.id) ||
      block.text.trim().length === 0
    ) {
      return block;
    }
    return {
      ...block,
      type: "text",
      metadata: { ...block.metadata, tableFallback: true },
    };
  });
  const textChunks = chunkBlocks({
    documentId: input.documentId,
    blocks: chunkInputBlocks,
    ...(input.documentTitle === undefined ? {} : { documentTitle: input.documentTitle }),
    ...(input.documentFilename === undefined ? {} : { documentFilename: input.documentFilename }),
    ...(input.documentSourcePath === undefined
      ? {}
      : { documentSourcePath: input.documentSourcePath }),
    maxChars,
    maxEmbeddingChars,
    ...(input.language === undefined ? {} : { language: input.language }),
  });
  const { textChunks: boundTextChunks, fallbackChunks } = bindImages({
    documentId: input.documentId,
    blocks: input.blocks,
    textChunks,
    ...(input.imageAssets === undefined ? {} : { imageAssets: input.imageAssets }),
    config: PROJECTION_CONFIG.multimodal,
    maxChunkChars: CHUNKING_CONFIG.maxChars,
  });
  const tableChunks = buildTableProjectionChunks({
    ...(input.documentTitle === undefined ? {} : { documentTitle: input.documentTitle }),
    blocks: input.blocks,
    tables: input.tables,
    cells: input.cells,
    config: PROJECTION_CONFIG.table as TableProjectionConfig,
    ...(input.tableProjectionLabels === undefined ? {} : { labels: input.tableProjectionLabels }),
  });

  const drafts: ChunkDraft[] = [
    ...boundTextChunks.map(
      (chunk): ChunkDraft => ({
        chunkType: chunk.chunkType,
        text: chunk.text,
        pageStart: chunk.pageStart,
        pageEnd: chunk.pageEnd,
        sectionPath: chunk.sectionPath,
        blockIds: chunk.blockIds,
        tableId: chunk.tableId,
        cellIds: chunk.cellIds,
        rowIndex: chunk.rowIndex,
        headerPath: chunk.headerPath,
        unit: chunk.unit,
        metadata: chunk.metadata,
      }),
    ),
    ...tableChunks,
    ...fallbackChunks,
  ];

  const chunks: Chunk[] = [];
  for (const draft of drafts) {
    chunks.push(
      finalizeChunk(
        input.documentId,
        chunks.length,
        draft,
        input.documentTitle,
        input.documentFilename,
        input.documentSourcePath,
        maxEmbeddingChars,
      ),
    );
  }
  return chunks;
}
