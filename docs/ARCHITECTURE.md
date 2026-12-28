# ayaka-rag Architecture

`ayaka-rag` is an evidence-first, retrieval-only TypeScript RAG SDK. It turns documents into canonical evidence in SQLite, builds rebuildable lexical and dense projections, and returns cited `SearchResult` evidence for host applications and agents.

It does **not** include an LLM, answer generation, tool wrappers, MCP/HTTP servers, or an agent framework.

## Public API

```ts
class Rag {
  static open(config: RagConfig, deps?: RagDependencies): Promise<Rag>;
  submitDocuments(paths: string | string[], opts?: SubmitDocumentsOptions): Promise<JobHandle>;
  search(query: string, opts?: SearchOptions): Promise<SearchResult>;
  status(): Promise<KBStatus>;
  close(): Promise<void>;
}
```

- `Rag.open` performs local validation, acquires a per-`dataDir` instance lock, opens/migrates SQLite, and constructs adapters. It does not make network requests or start the internal worker.
- `submitDocuments` validates paths/options, enqueues a persisted job, and returns a `JobHandle` (`id`, `snapshot`, `wait`, `cancel`, `retry`). The internal in-process worker starts lazily on the first submit.
- `search` validates the index, runs lexical + dense retrieval (plus exact lexical matching for identifier-like queries), fuses results with weighted RRF, optionally reranks and expands neighboring context, and returns citations sourced from SQLite.
- `status` reports readiness, counts, manifest, vector-store health, and configuration summary.
- `close` is idempotent, waits for an active job to finish, closes owned resources, and releases the instance lock.

## Components

```text
Host / Agent
   │  Rag API + structured SearchResult
   ▼
ayaka-rag core (TypeScript SDK)
   ├── Canonical evidence store (SQLite WAL, schema v2)
   │     documents / pages / blocks / tables / table_cells / chunks / artifacts
   ├── Ingestion pipeline
   │     parser adapter (default MinerU HTTP) → normalization → chunking
   │     → table text projections + image caption binding → embedding → vector upsert
   ├── Internal ingest queue
   │     SQLite ingest_jobs + automatic in-process worker (leases, retries, cancellation)
   ├── Retrieval pipeline
   │     query rules → FTS5 BM25 + dense search → weighted RRF
   │     → optional TEI-style rerank → budgeted context + neighbor expansion
   └── External adapters
         Parser (MinerU), VectorStore (Qdrant), Embedding HTTP, optional Rerank HTTP
```

### Source of truth and projections

- **SQLite** (`<dataDir>/ayaka.sqlite3`) is the single source of truth for canonical documents, pages, blocks, tables, cells, image assets, chunks, and manifest metadata.
- **FTS5 word BM25** (`chunks_fts_word`, `porter unicode61` with CJK bigram projection) and **Qdrant dense vectors** are rebuildable projections.
- `IndexManifest` records embedding model/normalize/dimension, vector store, lexical config, chunking hash, projection metadata, counts, and index version.
- Searches verify corpus/chunk/dense hashes, projection metadata, lexical projection state, vector-store count, and embedding dimension. Missing or stale indexes fail with `IndexNotReadyError` (`index_missing` / `index_stale` / `projection_missing` / ...); searches never rebuild implicitly.
- Vector point IDs are content-addressed by document/chunk/vector hash. Failed upserts/commits clean up newly written points while retaining previously committed evidence.

## Chunking and retrieval projections

- Text chunks are section-aware (`section_max`: max 1800 chars, max 12000 embedding chars) with document title + section path in `embeddingText`.
- Tables keep raw canonical cell text and structural header paths (expanded across merged headers). They are projected as `table_schema`, `table_row`, and `table_cell` text chunks with fixed character/row/cell budgets. No currency/number/unit/scale cleaning or table arithmetic is performed.
- Images with caption/description text are bound into the nearest same-page, same-section text chunk (`inline_neighbor`, deterministic tie-break, bounded budget). Unbound images with text become standalone `image` chunks; textless images remain canonical assets only.
- All chunk types share the same FTS5 + dense + RRF pipeline.
- `SearchOptions.filters` supports document IDs, pages, chunk types, and excluded chunk types across channels.

## Public data contracts

`CONTRACT_VERSION = "2"`.

- `SearchResult { contractVersion, query, indexVersion, hits, context }`.
- `EvidenceItem { citation, content, chunkType, rank, scores?, relation? }`; `scores` may contain `fused`, channel scores, and `rerank`.
- `Citation { id, documentId, chunkId, title, source, locator, media? }`:
  - `source`: URI, filename, content hash, parser version when available.
  - `locator`: pages, section path, block IDs, plus table ID/row index/cell IDs when applicable.
  - `media`: optional figure references (`figureId`, `blockId`, `page`, `kind`, `assetName?`, `mimeType?`).
- `context` contains budgeted evidence in hit order; canonical neighbor chunks/table rows may be appended with `relation { kind, anchorChunkId, anchorRank }` (hits themselves are unchanged).
- `KBStatus` reports state, issues, counts, index version, vector-store status, manifest, and a configuration summary.

## Query pipeline

1. Validate options and index readiness.
2. Analyze exact identifier queries with deterministic rules.
3. Start query embedding while running lexical FTS5 (and exact phrase) search.
4. Validate query vector dimension and query Qdrant dense with filters.
5. Fuse dense, lexical, and exact channels with RRF (`k = 60`, weights dense/lexical 1.0, exact 1.2).
6. Optionally rerank top candidates with a TEI-style HTTP `/rerank` endpoint:
   - Configured by `RagConfig.rerank`; enabled by default unless `retrieval.rerank: false`.
   - Per-query override via `SearchOptions.rerank`.
   - Request body `{ query, texts, truncate: true }`; strict `{ index, score }[]` response validation; bounded retries.
   - Runtime failures throw public `RerankError` (fail fast, no silent fallback).
7. Build context within chunk/character budgets, appending canonical neighbor evidence when budget allows.
8. Return `hits` (top K) and `context`.

`SearchOptions.onTrace` is an optional best-effort callback receiving minimal stage events (`index_check`, `embed`, `lexical`, `dense`, `fusion`, `rerank`, `context`). Events exclude query/document text, URLs, and secrets. Callback sync/async failures are isolated.

## Ingestion pipeline

1. Discover paths (deterministic ordering, supported types, hidden-directory skipping).
2. Parse in bounded waves (`ingest.parseConcurrency`); default parser is MinerU HTTP, or inject a custom `Parser`.
3. Normalize parsed output into canonical pages/blocks/tables/cells/image assets.
4. Build chunks: text → image binding → table projections → image fallback chunks.
5. Stream embedding batches (`embedding.batchSize`) and vector upserts (`ingest.upsertBatchSize`).
6. Commit canonical data + projections + manifest in a single SQLite transaction, then clean stale vectors.
7. Persist queue progress/results/errors; `JobHandle.wait` exposes per-file reports or `JobError`.

Ingestion state is stored in `ingest_jobs` within the same SQLite database. The internal worker handles single-active jobs, leases/heartbeats, stalled recovery, attempts/backoff, cancellation, retry, and retention without user-managed queues or workers.

## Configuration boundaries

`RagConfig` is strict; unknown fields are rejected.

- `dataDir`, optional `language`.
- `embedding` (required): `endpoint`, `model`, optional secrets, batch/timeout/normalize/input limits.
- `mineru` or injected `deps.parser`.
- `qdrant` or injected `deps.vectorStore`.
- Optional `rerank`: `endpoint`, optional secrets, timeout/candidate/text limits.
- `retrieval`: `topK`, `maxContextChars`, optional `rerank` default.
- `ingest`: `parseConcurrency`, `upsertBatchSize`.

Internal queue parameters, projection budgets, RRF/neighbor policies, and HTTP retry policies are fixed library constants recorded in manifest metadata/versioning where relevant.

## Error and safety model

All errors extend `AyakaRagError` with a stable `code` and optional `cause`:

- `ConfigError`, `InvalidArgumentError`, `IndexNotReadyError`
- `ParserError`, `EmbeddingError`, `VectorStoreError`, `RerankError` (with `retryable` where applicable)
- `StorageError`, `JobError`, `RagLockedError`, `IngestLockedError`, `IngestCancelledError`
- `AyakaRagError("closed")` after `Rag.close()`

Rules:

- Fail fast on invalid configuration/arguments, stale/mismatched indexes, lock conflicts, and closed instances.
- HTTP retries are bounded and limited to retryable transport/status failures; rerank failures surfaced to callers throw `RerankError`.
- API keys, Authorization headers, and secrets are not written to logs/errors/reports/job data; error/log text is truncated and redacted.
- A single `Rag` instance owns a `dataDir` via `<dataDir>/.rag.lock`; a write lock guards ingestion. Only single-host, single-writer use is supported.

## Non-goals and limits

- No LLM/generation/`ask`/prompt/judge/query decomposition/query rewrite.
- No VL embedding, image vector collection, page-as-image, or automatic VLM captions.
- No table arithmetic/negative-evidence inference or data cleaning; raw table evidence is returned for the host/LLM to interpret.
- No MCP/HTTP/CLI service, tool wrapper, framework binding, multi-tenant routing, distributed locking, or multi-host shared `dataDir`.
- Gated integration tests require externally supplied service URLs and are not part of the default test suite.
