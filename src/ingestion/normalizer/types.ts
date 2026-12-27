import type { Block, ImageAsset, Page, Table, TableCell } from "../../models.js";

export interface NormalizeParsedInput {
  payload: Record<string, unknown>;
  auxiliaryPayload?: Record<string, unknown> | null;
  documentId: string;
  sourcePath: string;
  sourceHash: string;
  filename: string;
  parserVersion?: string | null;
  genericTitlePrefixes?: readonly string[];
}

export interface NormalizedDocument {
  title: string;
  pages: Page[];
  blocks: Block[];
  tables: Table[];
  cells: TableCell[];
  imageAssets: ImageAsset[];
  metadata: Record<string, unknown>;
}
