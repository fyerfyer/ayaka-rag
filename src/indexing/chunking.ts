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

const SEGMENTATION_SEMANTICS_VERSION = 2;

const SENTENCE_SEGMENTERS = new Map<LanguageCode, Intl.Segmenter>();

function sentenceSegmenter(language: LanguageCode): Intl.Segmenter {
  const cached = SENTENCE_SEGMENTERS.get(language);
  if (cached !== undefined) return cached;
  const segmenter = new Intl.Segmenter(language, { granularity: "sentence" });
  SENTENCE_SEGMENTERS.set(language, segmenter);
  return segmenter;
}

function splitByUtf16Budget(text: string, maxChars: number): string[] {
  const pieces: string[] = [];
  let current = "";
  for (const char of text) {
    if (current.length > 0 && current.length + char.length > maxChars) {
      pieces.push(current);
      current = "";
    }
    current += char;
  }
  if (current.length > 0) pieces.push(current);
  return pieces;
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

function buildDocumentContextParts(
  documentTitle: string | undefined,
  documentFilename: string | undefined,
  documentSourcePath: string | undefined,
): string[] {
  const parts: string[] = [];
  const seen = new Set<string>();
  const push = (value: string | undefined): void => {
    const trimmed = value?.trim() ?? "";
    if (!trimmed) return;
    const key = normalizeSearchText(trimmed);
    if (!key || seen.has(key)) return;
    seen.add(key);
    parts.push(trimmed);
  };
  push(documentTitle);
  if (documentFilename !== undefined && documentFilename.trim().length > 0) {
    push(stripFinalExtension(documentFilename.trim()));
  }
  push(documentSourcePath);
  return parts;
}

function sameSectionPath(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  for (let index = 0; index < a.length; index += 1) {
    if (a[index] !== b[index]) return false;
  }
  return true;
}

function splitTextBySentence(text: string, maxChars: number, language: LanguageCode): string[] {
  const pieces: string[] = [];
  for (const { segment } of sentenceSegmenter(language).segment(text)) {
    if (segment.length <= maxChars) {
      pieces.push(segment);
    } else {
      pieces.push(...splitByUtf16Budget(segment, maxChars));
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

function makeEmbeddingText(
  documentTitle: string | undefined,
  documentFilename: string | undefined,
  documentSourcePath: string | undefined,
  sectionPath: readonly string[],
  text: string,
  maxEmbeddingChars: number,
): string {
  const context = [
    ...buildDocumentContextParts(documentTitle, documentFilename, documentSourcePath),
    ...sectionPath,
  ]
    .filter((part) => part.trim().length > 0)
    .join(" | ");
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
    if (!text) return;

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
      flush();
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
