import type { SearchOptions } from "@ayaka-rag/core";
import { InvalidArgumentError } from "@ayaka-rag/core";
import { buildToolInputSchemas, TOOL_DESCRIPTIONS } from "./schemas.js";
import type { RagMediaResult, RagToolAnnotations, RagTools, RagToolsSource } from "./types.js";
import {
  validateExecutionOptions,
  validateGetDocumentInput,
  validateGetMediaInput,
  validateGetTableInput,
  validateSearchInput,
} from "./validate.js";

const TOOL_ANNOTATIONS: RagToolAnnotations = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
};

function isRagToolsSource(value: unknown): value is RagToolsSource {
  if (typeof value !== "object" || value === null) return false;
  const candidate = value as Record<string, unknown>;
  return (
    typeof candidate.search === "function" &&
    typeof candidate.getDocument === "function" &&
    typeof candidate.getTable === "function" &&
    typeof candidate.getMedia === "function"
  );
}

export function createRagTools(rag: RagToolsSource): RagTools {
  if (!isRagToolsSource(rag)) {
    throw new InvalidArgumentError(
      "rag must expose read-only methods search, getDocument, getTable and getMedia",
    );
  }
  const schemas = buildToolInputSchemas();
  return {
    search: {
      name: "search",
      description: TOOL_DESCRIPTIONS.search,
      inputSchema: schemas.search,
      annotations: { ...TOOL_ANNOTATIONS },
      async execute(input, options) {
        const parsed = validateSearchInput(input);
        const execution = validateExecutionOptions(options, "search");
        const searchOptions: SearchOptions = {
          ...(parsed.topK === undefined ? {} : { topK: parsed.topK }),
          ...(parsed.maxContextChars === undefined
            ? {}
            : { maxContextChars: parsed.maxContextChars }),
          ...(parsed.filters === undefined ? {} : { filters: parsed.filters }),
          ...(parsed.rerank === undefined ? {} : { rerank: parsed.rerank }),
          ...(execution?.signal === undefined ? {} : { signal: execution.signal }),
        };
        return await rag.search(parsed.query, searchOptions);
      },
    },
    get_document: {
      name: "get_document",
      description: TOOL_DESCRIPTIONS.get_document,
      inputSchema: schemas.get_document,
      annotations: { ...TOOL_ANNOTATIONS },
      async execute(input, options) {
        validateExecutionOptions(options, "get_document");
        const parsed = validateGetDocumentInput(input);
        return await rag.getDocument(parsed.documentId);
      },
    },
    get_table: {
      name: "get_table",
      description: TOOL_DESCRIPTIONS.get_table,
      inputSchema: schemas.get_table,
      annotations: { ...TOOL_ANNOTATIONS },
      async execute(input, options) {
        validateExecutionOptions(options, "get_table");
        const parsed = validateGetTableInput(input);
        return await rag.getTable(parsed.tableId);
      },
    },
    get_media: {
      name: "get_media",
      description: TOOL_DESCRIPTIONS.get_media,
      inputSchema: schemas.get_media,
      annotations: { ...TOOL_ANNOTATIONS },
      async execute(input, options) {
        validateExecutionOptions(options, "get_media");
        const parsed = validateGetMediaInput(input);
        const media = await rag.getMedia(parsed.documentId, parsed.assetName);
        if (media === null) return null;
        const result: RagMediaResult = {
          documentId: media.documentId,
          name: media.name,
          mimeType: media.mimeType,
          byteLength: media.data.byteLength,
          dataBase64: Buffer.from(media.data).toString("base64"),
        };
        return result;
      },
    },
  };
}
