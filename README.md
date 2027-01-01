# ayaka-rag

[![CI](https://github.com/fyerfyer/ayaka-rag/actions/workflows/ci.yml/badge.svg)](https://github.com/fyerfyer/ayaka-rag/actions/workflows/ci.yml)
[![npm](https://img.shields.io/npm/v/%40ayaka-rag%2Fcore.svg)](https://www.npmjs.com/package/@ayaka-rag/core)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](https://github.com/fyerfyer/ayaka-rag/blob/main/LICENSE)

English | [简体中文](https://github.com/fyerfyer/ayaka-rag/blob/main/README.zh.md)

Evidence-first, minimal TypeScript RAG SDK. It turns documents into canonical evidence in SQLite, builds rebuildable lexical (FTS5 BM25) and dense (Qdrant) projections, and returns structured, cited `SearchResult` evidence. It does not generate answers, call an LLM, or bind to an agent framework.

## Highlights

- **Evidence-first contracts**: canonical documents, blocks, tables, cells, images, chunks and citations stored in SQLite (`<dataDir>/ayaka.sqlite3`); search returns `hits` and budgeted `context` with stable `citation` anchors (`CONTRACT_VERSION = "5"`).
- **Hybrid retrieval**: FTS5 word BM25 + exact identifier matching + Qdrant dense search, fused with weighted RRF; optional TEI-style HTTP rerank enabled by default when configured.
- **Structured evidence**: table schema/row projections with header paths and rowSpan handling; image caption binding and `getTable`/`getMedia` read-back; no numeric/currency/unit cleaning or table arithmetic.
- **Document lifecycle**: versioned updates by `sourcePath`, user metadata, metadata filters, `listDocuments`/`getDocument`/`deleteDocuments`, and `repairIndex` reconciliation.
- **Durable in-process ingestion**: SQLite-backed ingest jobs + automatic in-process worker started lazily by `submitDocuments()`; no separate service, CLI or Redis required.
- **Strict and explicit**: strict config/argument validation, fail-fast index readiness checks, stable error classes/codes, explicit `close()` drain semantics.
- **Minimal dependencies**: 8 runtime dependencies; no LLM/agent framework dependencies. An optional read-only tool package, [`@ayaka-rag/tools`](https://github.com/fyerfyer/ayaka-rag/tree/main/packages/tools), exposes framework-agnostic JSON Schema tools for host agents.

## Requirements & Install

- Node.js `>=22.12.0` (ESM).
- External services:
  - MinerU-compatible HTTP parser (`MinerUAdapter`) unless you inject a custom `Parser`.
  - Qdrant (`QdrantVectorStore`) unless you inject a custom `VectorStore`.
  - OpenAI-compatible embedding endpoint (`POST /embeddings`) is required.

```bash
npm install @ayaka-rag/core
# or pnpm add @ayaka-rag/core / yarn add @ayaka-rag/core
```

## Quick Start

```ts
import { Rag } from "@ayaka-rag/core";

const rag = await Rag.open({
  dataDir: "./kb",
  language: "en",
  embedding: {
    endpoint: "https://embedding.example.com/v1/embeddings",
    model: "bge-m3",
  },
  mineru: { baseUrl: "https://mineru.example.com" },
  qdrant: { url: "https://qdrant.example.com", collection: "ayaka_chunks" },
  // Optional: configured rerank is enabled by default; set retrieval.rerank=false to disable globally.
  rerank: {
    endpoint: "https://rerank.example.com/rerank",
    timeoutMs: 5000,
    maxCandidates: 64,
    maxTextChars: 4000,
  },
  retrieval: { topK: 10, maxContextChars: 14_000, rerank: true },
});

try {
  // Accepts paths/directories, path objects with metadata, or in-memory bytes objects.
  const handle = await rag.submitDocuments(["docs/"]);
  const report = await handle.wait({
    timeoutMs: 60_000,
    onProgress: (progress) => console.log(progress.stage, progress.percent),
  });
  console.log(report.total, report.ingested, report.skipped, report.failed);

  const result = await rag.search("what is the refund policy?", {
    topK: 5,
    // filters: { metadata: { tenant: "acme", public: true } },
    // rerank: false,
    // signal: abortController.signal,
  });
  console.log(result.hits, result.context);

  const firstHit = result.hits[0];
  const document = firstHit ? await rag.getDocument(firstHit.citation.documentId) : null;
  const tableId = firstHit?.citation.locator.tableId;
  const table = tableId === undefined ? null : await rag.getTable(tableId);
  const mediaRef = firstHit?.citation.media?.[0];
  const media =
    firstHit === undefined || mediaRef?.assetName === undefined
      ? null
      : await rag.getMedia(firstHit.citation.documentId, mediaRef.assetName);
  console.log(document, table, media);

  // Delete by document ID or resolved path; reconcile vector projections if needed.
  await rag.deleteDocuments({ paths: ["docs/old.pdf"] });
  const repair = await rag.repairIndex();
  console.log(repair);
} finally {
  // Host owns shutdown: close releases locks/resources and drains in-flight operations.
  await rag.close();
}
```

`Rag.open()` does local validation, opens/migrates SQLite (schema v5), acquires `<dataDir>/.rag.lock`, and constructs adapters. It does not perform network requests or start the ingestion worker until the first `submitDocuments()`.

## Public API

| Method | Purpose |
| --- | --- |
| `Rag.open(config, deps?)` | Open one `dataDir` (single live instance per data directory). |
| `submitDocuments(inputs, opts?)` | Enqueue path/directory/path-object/bytes inputs; returns `JobHandle`. |
| `JobHandle` | `id`, `snapshot()`, `wait({ timeoutMs?, onProgress? })`, `cancel(reason?)`, `retry()`. |
| `search(query, opts?)` | Returns `SearchResult` (`contractVersion`, `query`, `indexVersion`, `hits`, `context`). |
| `listDocuments()` / `getDocument(id)` | Stable public `Document` views (`id`, `version`, `sourcePath`, `sourceHash`, `filename`, `title`, `pageCount`, `parserVersion`, `createdAt`, `userMetadata`). |
| `getTable(tableId)` / `getMedia(documentId, assetName)` | Read back canonical table cells or image bytes for citations. |
| `deleteDocuments({ documentIds?, paths? })` | Delete documents/projections/artifacts; reports `deleted` and `missing`. |
| `repairIndex()` | Reconcile canonical chunks with the vector store (requires `VectorStore.listPointRefs`). |
| `status()` | Slim `KBStatus` summary with `state`, structured `issues`, counts, and configuration. |
| `close()` | Idempotent graceful shutdown; rejects new calls with code `closed`. |

## Configuration

`RagConfig` is strict: unknown fields are rejected with `ConfigError(code="invalid_config")` before creating directories/locks. Secrets can be passed via `apiKey` or `apiKeyEnv` (mutually exclusive).

| Section | Key fields / defaults |
| --- | --- |
| common | `dataDir` (required), `language?: "en" \| "zh"` (default `"en"`). |
| `embedding` (required) | `endpoint`, `model` (required); optional `apiKey`/`apiKeyEnv`, `batchSize=8`, `timeoutMs=120000`, `normalize=true`, `maxInputChars=12000`, `queryPrefix=""`, `documentPrefix=""`. Prefixes are prepended after truncating the original text. |
| `mineru` | `baseUrl` (required); optional `tier`, `ocrMode`, `pageRange`, `outputFormats`, `pollIntervalMs`, `timeoutMs`, `requestTimeoutMs`, `version`. |
| `qdrant` | `url` (required); optional `collection="ayaka_chunks"`, `apiKey`/`apiKeyEnv`, `timeoutMs`. |
| `rerank` | `endpoint` (required); optional `apiKey`/`apiKeyEnv`, `model`, `timeoutMs=5000`, `maxCandidates=64` (1..100), `maxTextChars=4000`. |
| `retrieval` | `topK=10` (1..100), `maxContextChars=14000`, `rerank?` (defaults to `true` when `rerank` config exists, otherwise `false`). |
| `ingest` | `parseConcurrency=2`, `upsertBatchSize=256`. |

`SearchOptions`: `topK`, `maxContextChars`, `filters` (`documentIds`, `pages`, `chunkTypes`, `excludeChunkTypes`, non-empty `metadata`), `rerank`, `onTrace`, `signal`. Filters are pushed into lexical SQL, dense filters, and neighbor checks. Detail: [docs/user/retrieval.md](https://github.com/fyerfyer/ayaka-rag/blob/main/docs/user/retrieval.md).

## Inputs, Metadata & Lifecycle

- Path inputs resolve to absolute local paths; directories expand supported files deterministically. Path objects `{ path, metadata? }` inherit metadata to expanded files.
- Bytes inputs `{ data: Uint8Array, filename, mimeType?, metadata? }` are staged atomically under `<dataDir>/cache/submissions/` and use logical `sourcePath` `memory:<filename>`; URL fetching is intentionally not provided.
- `UserMetadata` is a flat `Record<string, string | number | boolean>`; `SearchFilters.metadata` matches documents by exact AND per key/value.
- Same `sourcePath` + same content skips unless `force`/parser fingerprint changes or only `userMetadata` changed (metadata-only changes re-parse and update metadata while keeping `documentId`/`version`); same path + changed content creates a new `documentId` with `version + 1` and cleans old projections; same content at a different path skips and keeps the existing document's `sourcePath` (including `force`).
- `Citation.source.uri` equals `Document.sourcePath` (absolute path or `memory:<filename>`; staging paths are never exposed). It is a local identifier, not a guaranteed public URL; hosts exposing citations externally should sanitize or map it.
- Schema migrations run transactionally on open: v3 added `documents.version` + index, v4 added `documents.user_metadata_json`, v5 added incremental projection/digest state and indices. Databases newer than v5 fail fast with `StorageError(schema_mismatch)`.
- Detail: [docs/user/documents.md](https://github.com/fyerfyer/ayaka-rag/blob/main/docs/user/documents.md) and [docs/user/queue.md](https://github.com/fyerfyer/ayaka-rag/blob/main/docs/user/queue.md).

## Adapters & Evidence Boundaries

Custom `Parser` and `VectorStore` implementations are passed as the second argument to `Rag.open(config, { parser, vectorStore })`; their SPI types live on the `@ayaka-rag/core/adapters` subpath. Injected adapters must not be combined with the corresponding `mineru`/`qdrant` config, and ownership transfers to `Rag` on successful open.

```ts
import { Rag } from "@ayaka-rag/core";
import type { Parser, VectorStore } from "@ayaka-rag/core/adapters";

const rag = await Rag.open(
  {
    dataDir: "./kb",
    embedding: { endpoint: "https://embedding.example.com/v1/embeddings", model: "bge-m3" },
  },
  { parser: createMyParser(), vectorStore: createMyVectorStore() },
);
```

Operational boundaries:

- Only one live `Rag` instance per `dataDir` is supported (`.rag.lock` → `RagLockedError`). Ingestion, `deleteDocuments`, and `repairIndex` are serialized by `<dataDir>/.ingest.lock` (single host, single writer).
- `Rag.close()` rejects new calls immediately, waits for the active job and in-flight `search`/`status`/`deleteDocuments`/`repairIndex` operations, then closes adapters/SQLite and releases locks. Hosts should call it on `SIGINT`/`SIGTERM`; no process-exit hook or forced close is provided.
- Vector writes use a visibility barrier: intermediate Qdrant batches use `wait: false`, and the final batch uses `wait: true` before SQLite commit, so completed ingestion is immediately searchable. Cleanup failures surface explicitly (`VectorStoreError(cleanup_failed)` / `StorageError(artifact_error)`); `repairIndex()` reconciles orphan/missing vector points while canonical data and manifest exist.
- No LLM/answer generation, no `ask`/`asTool`, no MCP/HTTP/CLI server, no query decomposition/rewrites, no table arithmetic or numeric cleaning, no VL embedding/page-as-image, no RBAC/multi-tenant routing, and no URL downloading.
- `status().issues` uses stable `KBStatusIssueCode` values: `manifest_missing`, `no_chunks`, `index_stale`, `projection_missing`, `vector_count_mismatch`, `vector_store_unavailable`.

## Optional Read-Only Tools Package

`@ayaka-rag/tools` is a separate package (in this repository under `packages/tools`) that depends only on the `@ayaka-rag/core` public API and has no framework/LLM dependencies. It exposes framework-agnostic JSON Schema tool descriptors for host agents:

```bash
npm install @ayaka-rag/core @ayaka-rag/tools
```

```ts
import { Rag } from "@ayaka-rag/core";
import { createRagTools } from "@ayaka-rag/tools";

const tools = createRagTools(rag);
const result = await tools.search.execute({ query: "refund policy", topK: 5 });
const doc = await tools.get_document.execute({ documentId: "doc-..." });
const table = await tools.get_table.execute({ tableId: "t-..." });
const media = await tools.get_media.execute({ documentId: "doc-...", assetName: "fig.png" });
```

Tools are read-only (`search`, `get_document`, `get_table`, `get_media`) and preserve core `SearchResult`/`Citation`/`chunkId`/version semantics. `get_media` returns JSON-serializable `{ documentId, name, mimeType, byteLength, dataBase64 }`. See [packages/tools/README.md](https://github.com/fyerfyer/ayaka-rag/blob/main/packages/tools/README.md).

## Documentation

- Architecture overview: [docs/ARCHITECTURE.md](https://github.com/fyerfyer/ayaka-rag/blob/main/docs/ARCHITECTURE.md)
- Detailed user guides (Chinese):
  - [Queue & ingestion lifecycle](https://github.com/fyerfyer/ayaka-rag/blob/main/docs/user/queue.md)
  - [Documents, versions, metadata & repair](https://github.com/fyerfyer/ayaka-rag/blob/main/docs/user/documents.md)
  - [Retrieval, filters, cancellation & close](https://github.com/fyerfyer/ayaka-rag/blob/main/docs/user/retrieval.md)
- Tools package: [packages/tools/README.md](https://github.com/fyerfyer/ayaka-rag/blob/main/packages/tools/README.md)

## Development

```bash
pnpm install --frozen-lockfile
pnpm typecheck
pnpm lint
pnpm test
pnpm build
pnpm verify:package
./scripts/check.sh

# Local fixture micro-benchmarks (no external services)
pnpm build && node scripts/benchmark.mjs
pnpm build && node scripts/benchmark-storage.mjs

# Optional gated integration tests (real MinerU/Qdrant/embedding/rerank services)
AYAKA_INTEGRATION=1 pnpm test:integration
```

CI (`.github/workflows/ci.yml`) runs typecheck, lint, tests, build, and package verification on Node 22.x and 24.x. Release tags `vX.Y.Z` run `.github/workflows/release.yml`, verify that the tag matches both package versions, pack tarballs, publish with npm Trusted Publishing (OIDC), and create a GitHub Release; `workflow_dispatch` is a dry run that does not publish. The runtime dependency set is fixed at 8 packages: `better-sqlite3`, `@qdrant/js-client-rest`, `cheerio`, `marked`, `uuid`, `p-retry`, `p-map`, `zod`.

## License

MIT
