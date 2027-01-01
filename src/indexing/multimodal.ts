import type { Block, ImageAsset } from "../adapters.js";
import type { MediaReference } from "../contracts/retrieval.js";
import type { Chunk } from "../domain/chunks.js";
import { makeFigureId } from "../domain/ids.js";
import type { ChunkDraft } from "./table-projections.js";

export interface MultimodalConfig {
  strategy: "inline_neighbor";
  fallbackChunkType: "image";
  maxBoundImagesPerChunk: number;
  maxBindingChars: number;
}

export interface BindImagesInput {
  documentId: string;
  blocks: Block[];
  textChunks: Chunk[];
  imageAssets?: readonly ImageAsset[];
  config: MultimodalConfig;
  maxChunkChars: number;
}

export interface BindImagesResult {
  textChunks: Chunk[];
  fallbackChunks: ChunkDraft[];
}

function sameSectionPath(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  for (let index = 0; index < a.length; index += 1) {
    if (a[index] !== b[index]) return false;
  }
  return true;
}

function cloneChunk(chunk: Chunk): Chunk {
  const metadata: Record<string, unknown> = { ...chunk.metadata };
  if (Array.isArray(metadata.linkedFigureIds)) {
    metadata.linkedFigureIds = [...(metadata.linkedFigureIds as string[])];
  }
  if (Array.isArray(metadata.media)) {
    metadata.media = (metadata.media as MediaReference[]).map((media) => ({ ...media }));
  }
  return {
    ...chunk,
    sectionPath: [...chunk.sectionPath],
    blockIds: [...chunk.blockIds],
    cellIds: [...chunk.cellIds],
    headerPath: [...chunk.headerPath],
    metadata,
  };
}

function buildMediaReference(
  documentId: string,
  block: Block,
  asset: ImageAsset | undefined,
): MediaReference {
  const rawFigureId = block.metadata.figureId;
  const figureId =
    typeof rawFigureId === "string" && rawFigureId.length > 0
      ? rawFigureId
      : makeFigureId(documentId, block.pageIndex, block.orderIndex);
  const rawAssetName = block.metadata.image_asset;
  const assetName =
    asset?.name ??
    (typeof rawAssetName === "string" && rawAssetName.length > 0 ? rawAssetName : undefined);
  const reference: MediaReference = {
    figureId,
    blockId: block.id,
    page: block.pageIndex,
    kind: "image",
  };
  if (assetName !== undefined) reference.assetName = assetName;
  if (asset !== undefined && asset.mimeType.length > 0) reference.mimeType = asset.mimeType;
  return reference;
}

interface CandidateChunk {
  chunk: Chunk;
  distance: number;
  isPrevious: boolean;
}

export function bindImages(input: BindImagesInput): BindImagesResult {
  const chunks = input.textChunks.map(cloneChunk);
  const chunkById = new Map(chunks.map((chunk) => [chunk.id, chunk]));
  const blockById = new Map(input.blocks.map((block) => [block.id, block]));
  const assetByBlockId = new Map((input.imageAssets ?? []).map((asset) => [asset.blockId, asset]));
  const boundChars = new Map<string, number>();
  for (const chunk of chunks) boundChars.set(chunk.id, 0);

  const imageBlocks = input.blocks
    .filter((block) => block.type === "image")
    .sort(
      (left, right) =>
        left.pageIndex - right.pageIndex ||
        left.orderIndex - right.orderIndex ||
        left.id.localeCompare(right.id),
    );
  const fallbackChunks: ChunkDraft[] = [];

  for (const image of imageBlocks) {
    const imageText = image.text.trim();
    if (imageText.length === 0) continue;
    const mediaRef = buildMediaReference(input.documentId, image, assetByBlockId.get(image.id));
    const separator = "\n\n";
    const maxImageTextChars = Math.max(0, input.config.maxBindingChars - separator.length);
    const truncatedBinding = imageText.length > maxImageTextChars;
    const effectiveImageText = imageText.slice(0, maxImageTextChars);

    const candidates: CandidateChunk[] = [];
    for (const chunk of chunks) {
      if (!(chunk.pageStart <= image.pageIndex && image.pageIndex <= chunk.pageEnd)) continue;
      if (!sameSectionPath(chunk.sectionPath, image.sectionPath)) continue;
      let bestDistance = Number.POSITIVE_INFINITY;
      let bestOrder: number | null = null;
      for (const blockId of chunk.blockIds) {
        const block = blockById.get(blockId);
        if (block === undefined || block.pageIndex !== image.pageIndex) continue;
        const distance = Math.abs(block.orderIndex - image.orderIndex);
        if (
          distance < bestDistance ||
          (distance === bestDistance &&
            (bestOrder === null ||
              (block.orderIndex <= image.orderIndex && bestOrder > image.orderIndex) ||
              (block.orderIndex <= image.orderIndex === bestOrder <= image.orderIndex &&
                block.orderIndex < bestOrder)))
        ) {
          bestDistance = distance;
          bestOrder = block.orderIndex;
        }
      }
      if (bestOrder === null) continue;
      candidates.push({
        chunk,
        distance: bestDistance,
        isPrevious: bestOrder <= image.orderIndex,
      });
    }
    candidates.sort((left, right) => {
      if (left.distance !== right.distance) return left.distance - right.distance;
      if (left.isPrevious !== right.isPrevious) return left.isPrevious ? -1 : 1;
      if (left.chunk.chunkIndex !== right.chunk.chunkIndex) {
        return left.chunk.chunkIndex - right.chunk.chunkIndex;
      }
      return left.chunk.id.localeCompare(right.chunk.id);
    });

    let bound = false;
    for (const candidate of candidates) {
      const target = chunkById.get(candidate.chunk.id);
      if (target === undefined) continue;
      const metadata = target.metadata;
      const linkedFigureIds = Array.isArray(metadata.linkedFigureIds)
        ? (metadata.linkedFigureIds as string[])
        : [];
      if (linkedFigureIds.length >= input.config.maxBoundImagesPerChunk) continue;
      const alreadyIncluded =
        target.text.includes(imageText) ||
        (effectiveImageText.length > 0 && target.text.includes(effectiveImageText));
      const appendText = alreadyIncluded ? "" : `${separator}${effectiveImageText}`;
      const addedChars = appendText.length;
      const currentBoundChars = boundChars.get(target.id) ?? 0;
      if (currentBoundChars + addedChars > input.config.maxBindingChars) continue;

      if (appendText.length > 0) target.text += appendText;
      boundChars.set(target.id, currentBoundChars + addedChars);
      if (!target.blockIds.includes(image.id)) target.blockIds.push(image.id);
      if (!linkedFigureIds.includes(mediaRef.figureId)) linkedFigureIds.push(mediaRef.figureId);
      metadata.binding = "inline_neighbor";
      metadata.linkedFigureIds = linkedFigureIds;
      const mediaList = Array.isArray(metadata.media) ? (metadata.media as MediaReference[]) : [];
      mediaList.push({ ...mediaRef });
      metadata.media = mediaList;
      if (truncatedBinding && !alreadyIncluded) metadata.truncatedBinding = true;
      bound = true;
      break;
    }
    if (bound) continue;

    const truncatedFallback = imageText.length > input.maxChunkChars;
    const fallbackText = imageText.slice(0, input.maxChunkChars).trim();
    if (fallbackText.length === 0) continue;
    fallbackChunks.push({
      chunkType: "image",
      text: fallbackText,
      pageStart: image.pageIndex,
      pageEnd: image.pageIndex,
      sectionPath: [...image.sectionPath],
      blockIds: [image.id],
      tableId: null,
      cellIds: [],
      rowIndex: null,
      headerPath: [],
      unit: "",
      metadata: {
        binding: "fallback_image",
        media: [{ ...mediaRef }],
        linkedFigureIds: [mediaRef.figureId],
        ...(truncatedFallback ? { truncated: true } : {}),
      },
    });
  }

  return { textChunks: chunks, fallbackChunks };
}
