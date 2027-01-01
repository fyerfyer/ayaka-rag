import { CHUNKING_CONFIG, PROJECTION_CONFIG } from "../../config/index.js";
import type { LanguageCode } from "../../contracts/config.js";
import { stableHashWithLength } from "../../domain/ids.js";
import { loadLanguageResource } from "../../resources.js";
import { canonicalJson } from "../../storage/sqlite.js";
import {
  DEFAULT_TABLE_PROJECTION_LABELS,
  type TableProjectionLabels,
} from "../table-projections.js";

interface ChunkingHashInput {
  language: LanguageCode;
  tableProjection?: TableProjectionLabels;
}

type ChunkingHashLanguage = LanguageCode | ChunkingHashInput;

const SEGMENTATION_SEMANTICS_VERSION = 3;

const EMBEDDING_SURFACE_VERSION = 2;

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
