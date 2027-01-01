import type { Block, ImageAsset } from "../../adapters.js";
import { CHUNKING_CONFIG, PROJECTION_CONFIG } from "../../config/index.js";
import type { LanguageCode } from "../../contracts/config.js";
import type { Table, TableCell } from "../../contracts/documents.js";
import type { Chunk } from "../../domain/chunks.js";
import { makeChunkContentHash, makeChunkId } from "../../domain/ids.js";
import { bindImages } from "../multimodal.js";
import {
  buildTableProjectionChunks,
  type ChunkDraft,
  type TableProjectionConfig,
  type TableProjectionLabels,
} from "../table-projections.js";
import { chunkBlocks } from "./blocks.js";
import { makeEmbeddingText } from "./embedding-text.js";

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
