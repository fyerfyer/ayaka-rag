# @ayaka-rag/tools

Framework-agnostic read-only tool wrappers for [`@ayaka-rag/core`](https://www.npmjs.com/package/@ayaka-rag/core).

The package exposes four read-only tools with JSON Schema 2020-12 input schemas and typed async `execute` handlers. It has no framework or LLM dependencies; map the descriptors to your host (MCP, AI SDK, function calling, etc.).

## Install

```bash
npm install @ayaka-rag/core @ayaka-rag/tools
```

`@ayaka-rag/core` is a peer dependency (compatible range `^0.1.0` for this release).

## Usage

```ts
import { Rag } from "@ayaka-rag/core";
import { createRagTools } from "@ayaka-rag/tools";

const rag = await Rag.open({
  dataDir: "./kb",
  embedding: { endpoint: "https://embedding.example.com/v1/embeddings", model: "bge-m3" },
  mineru: { baseUrl: "https://mineru.example.com" },
  qdrant: { url: "https://qdrant.example.com", collection: "ayaka_chunks" },
});

const tools = createRagTools(rag);

const result = await tools.search.execute({
  query: "refund policy",
  topK: 5,
  filters: { metadata: { tenant: "acme" } },
});
console.log(result.contractVersion, result.hits, result.context);

const doc = await tools.get_document.execute({ documentId: "doc-..." });
const table = await tools.get_table.execute({ tableId: "t-..." });
const media = await tools.get_media.execute({ documentId: "doc-...", assetName: "fig.png" });
```

Pass an `AbortSignal` to `search`; it is forwarded to `Rag.search` (query embedding / rerank cancellation):

```ts
await tools.search.execute({ query: "refund policy" }, { signal: abortController.signal });
```

## Tools

| Tool | Input | Output |
| --- | --- | --- |
| `search` | `query` (required), optional `topK` (1..100), `maxContextChars`, `rerank`, `filters` (`documentIds`, `pages`, `chunkTypes`, `excludeChunkTypes`, non-empty `metadata`) | `SearchResult` unchanged (`contractVersion`, `query`, `indexVersion`, `hits`, `context`, citations). |
| `get_document` | `documentId` | `Document \| null` (same stable view as `Rag.getDocument`). |
| `get_table` | `tableId` | `{ table, cells } \| null`. |
| `get_media` | `documentId`, `assetName` | `{ documentId, name, mimeType, byteLength, dataBase64 } \| null`. |

Every tool descriptor has:

```ts
interface RagTool<Input, Output> {
  name: "search" | "get_document" | "get_table" | "get_media";
  description: string;
  inputSchema: {
    type: "object";
    properties: Record<string, unknown>;
    required?: string[];
    additionalProperties: false;
  };
  annotations: {
    readOnlyHint: true;
    destructiveHint: false;
    idempotentHint: true;
    openWorldHint: false;
  };
  execute(input: Input, options?: { signal?: AbortSignal }): Promise<Output>;
}
```

`RAG_TOOL_NAMES` exports the deterministic tool-name list. `createRagTools` returns an object keyed by those names.

## Mapping to hosts

- **MCP**: use `name`, `description`, `inputSchema` for `tools/list`, and call `execute(args)` from your tool handler; return structured content or formatted text and map thrown errors to tool errors.
- **AI SDK / function calling**: pass `description` and `inputSchema` as the tool schema and bind `execute` as the handler.
- **OpenAI strict mode**: the schemas use optional properties, so if you require `strict: true`, adapt the schema in your host.

## Boundaries and errors

- **Read-only**: only `search`, `getDocument`, `getTable`, and `getMedia` are accessed. No write APIs (`submitDocuments`, `deleteDocuments`, `repairIndex`, `close`) are exposed.
- **Validation**: tool boundaries reject non-object input, unknown fields and wrong types with `InvalidArgumentError` before calling `@ayaka-rag/core`. Field-level filter rules (metadata constraints, chunk types, empty arrays) continue to be validated by `@ayaka-rag/core`'s public API (single source of truth).
- **Errors propagate**: `IndexNotReadyError`, `RerankError`, `EmbeddingError`, `StorageError`, `AyakaRagError(closed)`, etc. are re-thrown unchanged; there is no silent fallback or empty-result substitution.
- **Missing resources**: `get_document`, `get_table`, and `get_media` return `null` when not found.
- **Media**: `get_media` returns base64 plus `byteLength` so results stay JSON-serializable. Large images can produce large strings; control output size in the host or use `Rag.getMedia` directly.
- **No LLM/planner**: this package does not implement query decomposition, multi-query orchestration, generation, MCP/HTTP servers or framework adapters.

## Development

From the repository root:

```bash
pnpm typecheck
pnpm lint
pnpm test
pnpm build
pnpm verify:package
```

## License

MIT
