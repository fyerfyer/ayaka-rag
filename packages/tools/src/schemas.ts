import type { JsonSchemaObject, RagToolName } from "./types.js";

export const TOOL_DESCRIPTIONS: Record<RagToolName, string> = {
  search:
    "Search the @ayaka-rag/core evidence index. Returns cited evidence hits and budgeted context from ingested documents; use the citation fields (documentId, chunkId, source.version, locator) to reference evidence.",
  get_document:
    "Read the canonical metadata of one ingested document by documentId. Returns null when the document does not exist.",
  get_table:
    "Read the full canonical table (structure, headers, cells) for a tableId referenced by a search citation. Returns null when the table does not exist.",
  get_media:
    "Read an image asset referenced by a search citation by documentId and assetName. Returns base64-encoded bytes with MIME type and byte length, or null when missing.",
};

const metadataSchema = {
  type: "object",
  minProperties: 1,
  maxProperties: 32,
  propertyNames: { pattern: "^[A-Za-z0-9_.-]{1,64}$" },
  additionalProperties: {
    anyOf: [{ type: "string", maxLength: 1000 }, { type: "number" }, { type: "boolean" }],
  },
  description:
    "Exact AND metadata filter over Document.userMetadata (non-empty flat object; string/number/boolean values).",
};

const filtersSchema = {
  type: "object",
  additionalProperties: false,
  properties: {
    documentIds: {
      type: "array",
      items: { type: "string" },
      description: "Restrict search to these document IDs (empty array matches nothing).",
    },
    pages: {
      type: "array",
      items: { type: "integer", minimum: 1 },
      description: "Restrict search to chunks overlapping these 1-based page numbers.",
    },
    chunkTypes: {
      type: "array",
      items: { enum: ["text", "table_row", "table_cell", "table_schema", "image"] },
      description: "Restrict search to these chunk types (empty array matches nothing).",
    },
    excludeChunkTypes: {
      type: "array",
      items: { enum: ["text", "table_row", "table_cell", "table_schema", "image"] },
      description: "Exclude these chunk types from search results.",
    },
    metadata: metadataSchema,
  },
  description: "Structured search filters combined with AND.",
};

export function buildToolInputSchemas(): Record<RagToolName, JsonSchemaObject> {
  return {
    search: {
      type: "object",
      additionalProperties: false,
      properties: {
        query: {
          type: "string",
          minLength: 1,
          description: "Natural-language or identifier query to search for.",
        },
        topK: {
          type: "integer",
          minimum: 1,
          maximum: 100,
          description: "Maximum number of hits to return (optional; uses configured default).",
        },
        maxContextChars: {
          type: "integer",
          minimum: 1,
          description: "Maximum context budget in characters (optional; uses configured default).",
        },
        rerank: {
          type: "boolean",
          description:
            "Per-query rerank override (optional; requires configured rerank, true/false).",
        },
        filters: filtersSchema,
      },
      required: ["query"],
    },
    get_document: {
      type: "object",
      additionalProperties: false,
      properties: {
        documentId: {
          type: "string",
          minLength: 1,
          description: "Document ID from search citations or document listings.",
        },
      },
      required: ["documentId"],
    },
    get_table: {
      type: "object",
      additionalProperties: false,
      properties: {
        tableId: {
          type: "string",
          minLength: 1,
          description: "Table ID from Citation.locator.tableId.",
        },
      },
      required: ["tableId"],
    },
    get_media: {
      type: "object",
      additionalProperties: false,
      properties: {
        documentId: {
          type: "string",
          minLength: 1,
          description: "Document ID owning the media asset.",
        },
        assetName: {
          type: "string",
          minLength: 1,
          description: "Asset name from Citation.media[].assetName.",
        },
      },
      required: ["documentId", "assetName"],
    },
  };
}
