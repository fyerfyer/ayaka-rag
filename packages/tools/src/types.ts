import type { Document, Rag, SearchFilters, SearchResult, Table, TableCell } from "@ayaka-rag/core";

export const RAG_TOOL_NAMES = ["search", "get_document", "get_table", "get_media"] as const;

export type RagToolName = (typeof RAG_TOOL_NAMES)[number];

export interface JsonSchemaObject {
  type: "object";
  properties: Record<string, unknown>;
  required?: string[];
  additionalProperties: false;
  [key: string]: unknown;
}

export interface RagToolAnnotations {
  readonly readOnlyHint: true;
  readonly destructiveHint: false;
  readonly idempotentHint: true;
  readonly openWorldHint: false;
}

export interface RagToolExecutionOptions {
  /** Only forwarded to Rag.search; the other tools do not accept cancellation. */
  signal?: AbortSignal;
}

export interface RagTool<Input, Output> {
  readonly name: RagToolName;
  readonly description: string;
  readonly inputSchema: JsonSchemaObject;
  readonly annotations: RagToolAnnotations;
  execute(input: Input, options?: RagToolExecutionOptions): Promise<Output>;
}

export interface SearchToolInput {
  query: string;
  topK?: number;
  maxContextChars?: number;
  filters?: SearchFilters;
  rerank?: boolean;
}

export interface GetDocumentToolInput {
  documentId: string;
}

export interface GetTableToolInput {
  tableId: string;
}

export interface GetMediaToolInput {
  documentId: string;
  assetName: string;
}

export interface RagTableResult {
  table: Table;
  cells: TableCell[];
}

export interface RagMediaResult {
  documentId: string;
  name: string;
  mimeType: string;
  byteLength: number;
  dataBase64: string;
}

export interface RagTools {
  readonly search: RagTool<SearchToolInput, SearchResult>;
  readonly get_document: RagTool<GetDocumentToolInput, Document | null>;
  readonly get_table: RagTool<GetTableToolInput, RagTableResult | null>;
  readonly get_media: RagTool<GetMediaToolInput, RagMediaResult | null>;
}

/** The read-only subset of the @ayaka-rag/core public facade consumed by this package. */
export type RagToolsSource = Pick<Rag, "search" | "getDocument" | "getTable" | "getMedia">;
