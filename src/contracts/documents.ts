export type MetadataValue = string | number | boolean;
export type UserMetadata = Record<string, MetadataValue>;

export interface Document {
  id: string;
  version: number;
  sourcePath: string;
  sourceHash: string;
  filename: string;
  title: string;
  pageCount: number;
  parserVersion: string | null;
  createdAt: string;
  userMetadata: UserMetadata;
}

export type SubmitDocumentInput =
  | string
  | { path: string; metadata?: UserMetadata }
  | { data: Uint8Array; filename: string; mimeType?: string; metadata?: UserMetadata };

export interface Table {
  id: string;
  blockId: string;
  documentId: string;
  pageIndex: number;
  bbox: number[] | null;
  caption: string;
  footnotes: string[];
  nRows: number;
  nCols: number;
  headerRows: number;
  headerCols: number;
  html: string;
  markdown: string;
  unit: string;
  scale: number;
}

export interface TableCell {
  id: string;
  tableId: string;
  documentId: string;
  rowIndex: number;
  colIndex: number;
  rowSpan: number;
  colSpan: number;
  text: string;
  isHeader: boolean;
  rowHeaderPath: string[];
  colHeaderPath: string[];
  normalizedText: string;
  numberValue: number | null;
  unit: string;
  scale: number;
}

export interface MediaAsset {
  documentId: string;
  name: string;
  mimeType: string;
  data: Uint8Array;
}

export interface DeleteDocumentsTargets {
  documentIds?: string[];
  paths?: string[];
}

export interface DeleteDocumentsResult {
  deleted: Array<{ documentId: string; sourcePath: string; version: number }>;
  missing: Array<{ kind: "documentId" | "path"; value: string }>;
}

export interface IndexRepairReport {
  expectedPoints: number;
  existingPoints: number;
  orphanPointsDeleted: number;
  missingPointsReembedded: number;
}
