import type { Block, ImageAsset, Page, Table, TableCell } from "../../models.js";

export interface SourceRef {
  path: string;
  filename: string;
  mimeType?: string;
}

export interface ParserSource extends SourceRef {
  documentId: string;
  sourceHash: string;
  bytes: Uint8Array;
}

export interface ParseContext {
  cacheDir?: string;
  signal?: AbortSignal;
}

export interface ParseResult {
  title: string;
  pages: Page[];
  blocks: Block[];
  tables: Table[];
  cells: TableCell[];
  imageAssets: ImageAsset[];
  parserVersion: string;
  parserFingerprint: string;
  normalizerVersion: string;
  cacheHit?: boolean;
  metadata?: Record<string, unknown>;
}

export interface Parser {
  readonly name: string;
  /**
   * Normalizer version this parser produces in ParseResult.normalizerVersion.
   * Defaults to NORMALIZER_VERSION when omitted.
   */
  readonly normalizerVersion?: string;
  supports(source: SourceRef): boolean;
  fingerprint(source: ParserSource): Promise<string>;
  parse(source: ParserSource, ctx?: ParseContext): Promise<ParseResult>;
  close(): Promise<void>;
}
