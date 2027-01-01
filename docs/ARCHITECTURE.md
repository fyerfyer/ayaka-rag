# ayaka-rag Architecture

`@ayaka-rag/core` (the `ayaka-rag` project) is an evidence-first, retrieval-only TypeScript RAG SDK. It turns documents into canonical evidence in SQLite, builds rebuildable lexical and dense projections, and returns cited `SearchResult` evidence for host applications and agents.

It does **not** include an LLM, answer generation, built-in tool wrappers / `asTool`, MCP/HTTP servers, or an agent framework. An optional standalone package, `@ayaka-rag/tools` (in `packages/tools` of the repository), provides read-only tool descriptors built on the public API.

## Public API

```ts
class Rag {
  static open(config: RagConfig, deps?: RagDependencies): Promise<Rag>;
  submitDocuments(
    inputs: SubmitDocumentInput | SubmitDocumentInput[],
    opts?: SubmitDocumentsOptions,
  ): Promise<JobHandle>;
  listDocuments(): Promise<Document[]>;
  getDocument(documentId: string): Promise<Document | null>;
  deleteDocuments(targets: DeleteDocumentsTargets): Promise<DeleteDocumentsResult>;
  getTable(tableId: string): Promise<{ table: Table; cells: TableCell[] } | null>;
  getMedia(documentId: string, assetName: string): Promise<MediaAsset | null>;
  repairIndex(): Promise<IndexRepairReport>;
  search(query: string, opts?: SearchOptions): Promise<SearchResult>;
  status(): Promise<KBStatus>;
  close(): Promise<void>;
}
```

The root package `@ayaka-rag/core` exports only the curated SDK API and public contract types (`Rag`, `JobHandle`, errors, `CONTRACT_VERSION = "5"`, documents, retrieval/job/status/config contracts). Adapter SPI types (`Parser`, `ParserSource`, `SourceRef`, `ParseContext`, `ParseResult`, `Page`, `Block`, `ImageAsset`, `VectorStore`, `CollectionSpec`, `VectorPayload`, `VectorRecord`, `VectorFilters`, `VectorQuery`, `VectorHit`, `VectorPointRef`) live on the `@ayaka-rag/core/adapters` subpath.

## Packages

- `@ayaka-rag/core` (repository root): the core SDK package described in this document; it has the 8 runtime dependencies and no framework/LLM dependencies.
- `@ayaka-rag/tools` (`packages/tools`): optional standalone package depending only on the `@ayaka-rag/core` peer public API. It exposes framework-agnostic, read-only JSON Schema tool descriptors (`search`, `get_document`, `get_table`, `get_media`) with no framework or LLM dependencies and does not add any core API. It never exposes write operations (`submitDocuments`, `deleteDocuments`, `repairIndex`, `close`).

- `Rag.open(config, deps?)` performs local validation, acquires a per-`dataDir` instance lock, opens/migrates SQLite (schema v5), and constructs adapters. It accepts only two parameters (any runtime third argument is ignored) and does not make network requests or start the internal worker.
- `submitDocuments` accepts strings (file/directory paths), path objects `{ path, metadata? }`, or in-memory bytes objects `{ data: Uint8Array, filename, mimeType?, metadata? }` (mixed arrays allowed; empty array is a no-op job). Paths resolve to absolute logical `sourcePath`; bytes inputs stage atomically under `<dataDir>/cache/submissions/<uuid>/<sanitizedFilename>` with logical `sourcePath` `memory:<filename>`, and directory metadata is inherited by expanded files. It validates metadata/options strictly (fail fast `InvalidArgumentError`), enqueues a persisted job (job data v2 with a backward-compatible reader for legacy v1 path jobs), and returns a `JobHandle` (`id`, `snapshot`, `wait`, `cancel`, `retry`). `JobHandle` requires an internal construction token: calling `new JobHandle(...)` directly throws `InvalidArgumentError` at runtime and is not constructible from package types. The internal in-process worker starts lazily on the first submit; staged bytes are cleaned only after the job `completed` state is successfully persisted (including per-file failure/unsupported partial reports), never when the lease/owner was lost before completion persistence, and are retained on job failure/cancel for job retry. URL download is intentionally not provided (the host downloads bytes and passes them in). Supported document/media formats share one internal MIME/extension table (pdf/doc/docx/ppt/pptx/xls/xlsx/rtf/odt/ods/odp/epub/ofd/html/htm/mhtml/csv/tsv/png/jpg/jpeg/webp/bmp plus parser MIME aliases such as `text/rtf`, `application/csv`, `message/rfc822`, `application/x-mimearchive`, `image/x-ms-bmp`).
- `listDocuments` / `getDocument` expose canonical documents (sorted by `sourcePath`, `id`) as a stable public `Document` view (`id`, `version`, `sourcePath`, `sourceHash`, `filename`, `title`, `pageCount`, `parserVersion`, `createdAt`, `userMetadata`; parser fingerprint, normalizer version, and internal metadata are not exposed), including required `Document.userMetadata` (`Record<string, string | number | boolean>`, flat, persisted in `documents.user_metadata_json`); `Document.version` increments when a same-path document's content changes (old version chunks/vectors/artifacts are cleaned after the new version commits). Same-content re-submission at the same path skips unless `force`; metadata-only changes on the same path/content reparse/commit the same document ID while keeping `version` unchanged; same content at a different path keeps sourceHash dedupe semantics.
- `deleteDocuments` accepts `{ documentIds?, paths? }` (paths resolved; unknown/missing targets reported in `missing`), holds the `.ingest.lock` write lock, removes SQLite rows/FTS rows/manifest updates, Qdrant points, and artifact directories, and returns `{ deleted, missing }`. Deleting the last chunked document removes the manifest; the store reports `empty` when no documents remain, or `not_ready` if only 0-chunk documents remain (`search` throws `IndexNotReadyError(index_missing)`). `paths` delete/re-ingest handle all legacy same-path documents.
- `getTable` returns full canonical table metadata and cells; `getMedia` safely reads canonical image asset bytes/mime by `(documentId, assetName)` without exposing filesystem paths (empty strings/path separators/`..`/control chars throw `InvalidArgumentError`; missing returns `null`).
- `repairIndex` reconciles the vector projection with canonical chunks: validates manifest/chunks (`IndexNotReadyError(index_missing)` on empty), holds `.ingest.lock` (`IngestLockedError` on conflict), validates manifest hashes/counts/index compatibility and then the lexical projection (`lexical.projectionIssue()` non-null throws `IndexNotReadyError(projection_missing)` before any vector-store read/write), requires optional `VectorStore.listPointRefs()` (Qdrant pages via `scroll`; unsupported stores throw `VectorStoreError(operation_failed, retryable=false)`), deletes orphan points, re-embeds/upserts missing points per document in batches validated against manifest dimension, verifies final `count()`, and returns `IndexRepairReport`. It never rebuilds canonical/FTS/manifest; a damaged lexical projection must be repaired by re-ingesting documents.
- `search` validates the index (deep validation cached per `manifest.indexVersion`; `status` always deep-checks), pushes `filters` into lexical SQL, dense vector filters, and neighbor field checks (empty filter arrays match nothing; no full chunk-id materialization), runs lexical + dense retrieval (plus exact lexical matching for identifier-like queries), fuses results with weighted RRF, optionally reranks, selects top-K hits with a per-logical-table cap of 2 `table_row` chunks (duplicate editions with the same caption/section/shape/header labels are grouped together) (higher-ranked rows beyond the cap are skipped; overflow rows only backfill when fewer than K candidates are available), and expands neighboring context (same-section/same-projection-class boundaries, plus an immediate previous-section text tail when the preceding canonical text chunk is long enough; table rows use same-table row adjacency), returning citations sourced from SQLite (with `source.version` and optional `truncated` evidence flag). `Citation.source.uri` equals `Document.sourcePath` (resolved absolute path for path inputs, `memory:<filename>` for bytes inputs; physical staging paths never leak); it is a local source identifier rather than a guaranteed public URL/anonymous ID, so hosts exposing citations externally should sanitize/map it or use bytes inputs, and moving `dataDir` does not rewrite stored paths. `SearchFilters.chunkTypes`/`excludeChunkTypes` are typed as `ChunkType[]` and reject unknown chunk types at runtime with `InvalidArgumentError`. `SearchFilters.metadata` is a strictly validated non-empty flat metadata object matched as exact AND on every key/value; lexical/exact SQL adds `documents.user_metadata_json` `json_extract` predicates, dense search intersects the metadata-matched document IDs with `filters.documentIds` and passes the effective `documentIds` plus other filters to the vector store (never the metadata object), and neighbor expansion requires matched document IDs (empty matches short-circuit with skipped `empty_filters` trace). `SearchOptions.signal` cancels query embedding/rerank HTTP work (`EmbeddingError`/`RerankError` code `aborted`, trace error event). Query embeddings are requested via `EmbeddingClient.embedQuery` (with `queryPrefix`); ingestion/repair uses `embedDocuments` (with `documentPrefix`).
- `status` reports a slim summary: `state`, structured `issues`, `dataDir`, `indexVersion`, `builtAt`, `counts`, `configuration` (`language`, `embedding { model, dimension, normalize, maxInputChars, queryPrefix, documentPrefix }`, `chunkingHash`, `lexical`, `vectorStore`), and `vectorStore` health. It always performs deep index validation including vector-store count; the internal manifest is not exposed. `KBStatus.issues` is `KBStatusIssue[]` (`{ code: KBStatusIssueCode; message: string }`) with stable codes `manifest_missing | no_chunks | index_stale | projection_missing | vector_count_mismatch | vector_store_unavailable`; messages and `state` logic are unchanged.
- `close` is idempotent, marks the instance closed immediately (new calls including `search` reject with `AyakaRagError(closed)`), waits for an active job and all in-flight operations (`search`, `status`, `deleteDocuments`, `repairIndex`) to drain, closes owned resources, and releases the instance lock.

## Components

```text
Host / Agent
   │  Rag API + structured SearchResult
   ▼
@ayaka-rag/core (TypeScript SDK)
   ├── Canonical evidence store (SQLite WAL, schema v5; incremental lexical/digest projection maintenance)
   │     documents(version, user_metadata_json) / pages / blocks / tables / table_cells / chunks / artifacts
   │     (document-scoped commit/delete updates lexical projection and manifest state incrementally;
   │      full canonical hash/projection checks remain on status/first-search/repair validation)
   ├── Ingestion pipeline
   │     parser adapter (default MinerU HTTP) → normalization → chunking
   │     → table text projections + image caption binding → embedding → vector upsert
   ├── Internal ingest queue
   │     SQLite ingest_jobs + automatic in-process worker (leases, retries, cancellation)
   ├── Retrieval pipeline
   │     query rules → FTS5 BM25 + dense search → weighted RRF
   │     → optional TEI-style rerank → budgeted context + neighbor expansion
   │     (cached index validation per manifest.indexVersion, SQL filter pushdown, signal cancellation)
   ├── Index repair
   │     canonical refs ↔ VectorStore.listPointRefs (Qdrant scroll) under .ingest.lock
   └── External adapters
         Parser (MinerU), VectorStore (Qdrant), Embedding HTTP, optional Rerank HTTP
```

### Source of truth and projections

- **SQLite** (`<dataDir>/ayaka.sqlite3`) is the single source of truth for canonical documents, pages, blocks, tables, cells, image assets, chunks, and manifest metadata.
- **FTS5 word BM25** (`chunks_fts_word`, `porter unicode61` with CJK bigram projection) and **Qdrant dense vectors** are rebuildable projections.
- Internal `IndexManifest` records embedding model/normalize/dimension plus effective `maxInputChars`/`queryPrefix`/`documentPrefix` (legacy manifests missing these fields are interpreted as `maxInputChars=12000` and empty prefixes), vector store, lexical config, chunking hash, projection metadata, counts, and index version. Changing any recorded embedding setting against an existing manifest fails with `IndexNotReadyError(index_stale)`. `status()` exposes only stable summary fields (`indexVersion`, `builtAt`, `configuration`, `counts`) instead of the manifest.
- The first search for a `manifest.indexVersion` verifies corpus/chunk/dense hashes, projection metadata, lexical projection state, manifest counts, vector-store count, and embedding dimension; subsequent searches on the same manifest version reuse that in-memory verification (O(1) manifest read). Ingestion/deletion/replacement writes a new `manifest.indexVersion` when the index content hashes (canonical documents/chunks, embedding texts, chunking/projection/vector-store compatibility) change; metadata-only updates or same-content forced re-parses whose index hashes are unchanged keep `indexVersion` and update `builtAt`. `status()` always performs the deep verification. Missing or stale indexes fail with `IndexNotReadyError` (`index_missing` / `index_stale` / `projection_missing` / ...); searches never rebuild implicitly. Direct out-of-band SQLite tampering without a manifest version change is surfaced by `status()` or reopening, not by cached search.
- Vector point IDs are content-addressed by document/chunk/vector hash. `VectorStore.upsert(records, options?: { wait?: boolean })` defaults to `wait: true` when omitted; ingestion verifies the collection once per `addDocuments` job and dimension, overlaps embedding with at most one in-flight upsert batch, writes intermediate batches with `wait: false`, and finishes the last batch with `wait: true` before SQLite commit so completed ingestion is immediately searchable. Qdrant writes only the minimal payload needed for filtering/reconciliation (`chunk_id`, `document_id`, `vector_hash`, `chunk_type`, `pages`), requests `chunk_id`/`vector_hash` on search (and `document_id`/`chunk_id`/`vector_hash` for `listPointRefs`), and creates payload indexes only for `document_id`/`chunk_type`/`pages`; older collections/points with extra payload fields remain readable. Failed upserts/commits settle in-flight writes, then clean up newly written points while retaining previously committed evidence. `VectorStore.listPointRefs?()` exposes an optional reconciliation SPI (Qdrant `scroll` pages with strict payload field validation); `repairIndex()` deletes orphan points and re-embeds/upserts missing points idempotently under `.ingest.lock`.
- Document replacement and `deleteDocuments` commit canonical/FTS/manifest changes atomically in SQLite, then remove affected Qdrant points and artifact directories. Vector and artifact cleanup are attempted independently before the first cleanup error is raised; cleanup failures surface explicitly (`VectorStoreError(cleanup_failed)` / `StorageError(artifact_error)`) and are never silently swallowed. `repairIndex()` can reconcile orphan/missing vector points only while canonical data and the manifest exist; after deleting the last chunked document (which removes the manifest), clean the vector store manually or re-ingest a document before calling `repairIndex()`.

## Chunking and retrieval projections

- Text chunks are section-aware (`section_max`: max 1800 chars, max 12000 embedding chars) with document title, filename/source context, and section path in `embeddingText`; context parts are de-duplicated against each other and against normalized body lines/`|` segments (canonical `text` is unchanged), and heading-only text chunks are not emitted (oversized bodies carry a leading title/heading into the first split piece when budget allows; standalone title/heading blocks remain canonical section metadata only). Generic/repeated running-header titles are skipped in favor of a concrete title or filename stem, and filename/source are also indexed in FTS document context. Sentence segmentation uses an explicit `Intl.Segmenter(language, { granularity: "sentence" })` locale (default `"en"`, cached per language) rather than the host default locale; oversized sentence splitting and `embeddingText` truncation are UTF-16 surrogate-pair safe (never emit lone surrogates; a single code point may occupy 2 code units when the budget is 1). The chunking hash includes segmentation and embedding-surface semantics versions, so indexes built with old chunking semantics are explicitly `IndexNotReadyError(index_stale)`.
- Tables keep raw canonical cell text and structural header paths (expanded across merged headers). Header cells come from explicit `thead`/`th`/`scope` markup (empty header cells are ignored) or generic inference from merged headers, multi-row group/sub-header rows, first-row text-vs-data, sparse/key-value first columns, and first-column labels. HTML `<caption>` is captured as a caption fallback. Table projections use canonical cell spans to propagate rowSpan labels into continuation rows and include caption plus the nearest section heading context (deduplicated, bounded). They are projected as `table_schema` + `table_row` chunks by default, with `table_cell` fallback chunks only for cells omitted by a truncated row (fixed character/row/cell budgets, capped). No currency/number/unit/scale cleaning or table arithmetic is performed. Indexes built with older table projection/header semantics are rejected as stale until rebuilt.
- Query/document normalization is shared and deterministic: Unicode NFKC, dash/whitespace/CJK-alphanumeric boundary normalization, CJK+short-digit reference tokens, and structured identifier exact matching (including punctuation/spacing variants via compact keys).
- Images with caption/description text are bound into the nearest same-page, same-section text chunk (`inline_neighbor`, deterministic tie-break, bounded budget). Unbound images with text become standalone `image` chunks; textless images remain canonical assets only. Supported image formats are png/jpg/jpeg/webp/bmp; normalized MIME is canonical (`image/x-ms-bmp` → `image/bmp`), data URIs/`.bmp` sources/`BM` magic bytes are recognized, unknown formats (e.g. gif) are ignored, and `getMedia` maps extensions to `image/png`, `image/jpeg`, `image/webp`, `image/bmp` (unknown `application/octet-stream`). Custom Parser image assets are canonicalized to safe basenames and deterministically de-duplicated per document (first keeps its name, later collisions get `-2`, `-3`, … before the extension, including collisions with already-taken suffixed names), and block `metadata.image_asset`, citation media `assetName`, and stored asset filenames stay consistent.
- All chunk types share the same FTS5 + dense + RRF pipeline.
- `SearchOptions.filters` supports document IDs, pages, chunk types, excluded chunk types, and user metadata across channels. `metadata?: UserMetadata` must be a non-empty flat object (keys `^[A-Za-z0-9_.-]{1,64}$`, max 32 keys; string ≤1000 chars / finite number / boolean) matched as exact AND per key/value combined with all other filters; metadata queries matching zero documents short-circuit as empty results with skipped trace events. `chunkTypes`/`excludeChunkTypes` are `ChunkType[]` (`text`, `table_row`, `table_cell`, `table_schema`, `image`; unknown values throw `InvalidArgumentError`). Filters are pushed into FTS5 SQL `WHERE` (including metadata EXISTS predicates), Qdrant dense filters, and neighbor chunk field checks; empty arrays (`documentIds: []`, `pages: []`, `chunkTypes: []`) match nothing and short-circuit with skipped trace events, while `excludeChunkTypes: []` is a no-op.
- Neighbor expansion stays within projection boundaries (text↔text, image↔image, table projections within the same table; `table_row` neighbors use same-table row adjacency) and re-applies `filters` (including metadata-matched document IDs) to each neighbor chunk. Normalized duplicate text/image neighbor content (punctuation/quote/whitespace variants) is skipped against hits and earlier neighbors. Non-small-table anchors receive one neighbor each in rank order before second neighbors fill remaining budget; small tables keep greedy expansion. For small tables (at most 16 data rows) a hit `table_row` may expand remaining rows of the same table into context in rank order, within the 6-neighbor budget; larger tables keep the 1-row window / 2-neighbors-per-anchor policy. Text anchors may additionally include the immediately preceding canonical text chunk (`chunkIndex - 1`) in the same document even across a section boundary when its trimmed text has at least 20 characters; projection/table/image boundaries and same-section text rules remain unchanged, and the relation kind stays `neighbor_chunk`. Context budgets allow up to 14 chunks and 6 neighbor chunks per query.

## Public data contracts

`CONTRACT_VERSION = "5"`.

- `SearchResult { contractVersion, query, indexVersion, hits, context }`.
- `EvidenceItem { citation, content, chunkType: ChunkType, rank, scores: EvidenceScores, relation?, truncated? }`; `scores` is required and `scores.channels` is always present; `fused` is set on hits and `rerank` when reranked; `truncated` is `true` when chunk projection, media binding, or context budget truncated the evidence.
- `Citation { id, documentId, chunkId, title, source, locator, media? }`:
  - `source`: required `uri` (`Document.sourcePath`: resolved absolute path for path inputs or `memory:<filename>` for bytes inputs; never a staging path), required `filename`, required `contentHash`, optional `parserVersion`, and required document `version`.
  - `locator`: pages, section path, block IDs, plus table ID/row index/cell IDs when applicable.
  - `media`: optional figure references (`figureId`, `blockId`, `page`, `kind`, `assetName?`, `mimeType?`).
- `Document { id, version, sourcePath, sourceHash, filename, title, pageCount, parserVersion, createdAt, userMetadata }`; `MetadataValue = string | number | boolean`; `UserMetadata = Record<string, MetadataValue>`; `SubmitDocumentInput = string | { path, metadata? } | { data: Uint8Array, filename, mimeType?, metadata? }`. `Document.userMetadata` is required and defaults to `{}` for legacy/migrated v3/v4 documents.
- `MediaAsset { documentId, name, mimeType, data: Uint8Array }`; `DeleteDocumentsTargets { documentIds?: string[]; paths?: string[] }`; `DeleteDocumentsResult { deleted: Array<{ documentId, sourcePath, version }>, missing: Array<{ kind: "documentId" | "path", value }> }`.
- `Table`/`TableCell` keep their canonical fields (including header paths and `unit`/`scale`/`normalizedText`/`numberValue` placeholders); `getTable` returns them unchanged.
- `IndexRepairReport { expectedPoints, existingPoints, orphanPointsDeleted, missingPointsReembedded }`; `SearchOptions.signal?: AbortSignal`; `SearchOptions.onTrace?: (event: SearchTraceEvent) => void | Promise<void>`; `VectorStore.upsert(records, options?: { wait?: boolean })` (default `wait: true`) and `VectorStore.listPointRefs?(): Promise<VectorPointRef[]>` with `VectorPointRef { documentId, chunkId, vectorHash }` (SPI types on `@ayaka-rag/core/adapters`).
- `KBStatusIssueCode = "manifest_missing" | "no_chunks" | "index_stale" | "projection_missing" | "vector_count_mismatch" | "vector_store_unavailable"`; `KBStatusIssue { code: KBStatusIssueCode; message: string }`; `KBStatus.issues` is `KBStatusIssue[]` (type-only exports `KBStatusIssue`/`KBStatusIssueCode`).
- `context` contains budgeted evidence in hit order; canonical neighbor chunks/table rows may be appended with `relation { kind, anchorChunkId, anchorRank }` (hits themselves are unchanged).
- `KBStatus { state, issues, dataDir, indexVersion, builtAt, counts, configuration, vectorStore }`; `configuration.embedding` includes runtime `model`/`dimension`/`normalize`/`maxInputChars`/`queryPrefix`/`documentPrefix` (`dimension` from manifest, `null` when absent). Internal manifests and projection details are not exposed.

## Query pipeline

1. Validate options/filters (including `signal` shape and non-empty valid `filters.metadata`) and index readiness (cached per `manifest.indexVersion`; failures are not cached). If `filters.metadata` is present, resolve matching document IDs first; if none match (or intersection with `filters.documentIds` is empty) return empty `hits`/`context` with skipped trace stages without embedding. If `filters` match no canonical chunks (`hasChunksMatchingFilters`, same SQL builder incl. metadata), return empty results with the same skipped trace stages.
2. Analyze exact identifier queries with deterministic rules.
3. Start query embedding while running lexical FTS5 (and exact phrase) search with filters pushed into SQL; both receive the cancellation signal on HTTP.
4. Validate query vector dimension and query Qdrant dense with effective filters: metadata-matched documents become/intersect `documentIds`; other filters pass through unchanged and the metadata object is never sent to Qdrant.
5. Fuse dense, lexical, and exact channels with RRF (`k = 60`, weights dense/lexical 1.0, exact 1.2).
6. Optionally rerank top candidates with a TEI-style HTTP `/rerank` endpoint:
   - Configured by `RagConfig.rerank`; enabled by default unless `retrieval.rerank: false`. Default candidate pool is 64 (`maxCandidates` 1..100); default lexical/dense channel depth and fusion candidate depth are also 64.
   - Per-query override via `SearchOptions.rerank`; `signal` is passed to the rerank request.
   - Rerank text selection uses exact-identifier and lexical coverage rules: exact identifier queries always send document metadata (`title`, `filename`, `sectionPath`, body); semantic queries whose query-token coverage in the candidate body is below 0.40 also send metadata, while higher-coverage candidates send only the body. Metadata text over `maxTextChars` falls back to title + section path + body without filename and truncates to `maxTextChars`; body-only text also truncates to `maxTextChars`.
   - Request body `{ query, texts, truncate: true }`, or `{ model, query, texts, truncate: true }` when `rerank.model` is configured; strict `{ index, score }[]` response validation; bounded retries.
   - Runtime failures and aborts throw public `RerankError` (fail fast, no silent fallback).
7. Select top-K hits in ranked order with a per-logical-table cap of 2 `table_row` chunks (rows from the same table group beyond the cap are held in overflow and only backfill when fewer than K other candidates exist, preserving the original candidate order as a stable subsequence; `table_schema`, `table_cell`, text/image, and different tables are uncapped).
8. Build context within chunk/character budgets, appending canonical neighbor evidence when budget allows and boundary/filter rules pass.
9. Return `hits` (top K) and `context`.

`SearchOptions.signal` aborts in-flight query embedding (`EmbeddingError` code `aborted`) or rerank (`RerankError` code `aborted`) and emits the corresponding error trace event; dense vector-store search itself has no cancellation parameter.

`SearchOptions.onTrace` is an optional best-effort callback receiving minimal stage events (`index_check`, `embed`, `lexical`, `dense`, `fusion`, `rerank`, `context`). Events exclude query/document text, URLs, and secrets. Callback sync/async failures are isolated.

## Ingestion pipeline

1. Discover inputs (path/directory expansion with metadata inheritance, deterministic ordering, supported types, hidden-directory skipping, or staged bytes files read via `readPath` with logical `sourcePath` `memory:<filename>`).
2. Parse in bounded waves (`ingest.parseConcurrency`); default parser is MinerU HTTP, or inject a custom `Parser`. Parser sources use the logical source path (`ref.path`) while bytes are read from `readPath`.
3. Normalize parsed output into canonical pages/blocks/tables/cells/image assets (shared media-type table; BMP/`BM` magic and `image/x-ms-bmp` normalized to `image/bmp`; conflicting image asset names deterministically suffixed).
4. Build chunks: text (explicit configured-language sentence segmentation; UTF-16 surrogate-safe splitting/truncation) → image binding → table projections → image fallback chunks.
5. Stream embedding batches (`embedding.batchSize`) with bounded overlap against vector upserts (`ingest.upsertBatchSize`): at most one upsert batch is in flight, order and progress stay deterministic, intermediate batches use `wait: false`, and the final batch uses `wait: true` as a visibility barrier before commit; collection verification is cached per job and dimension.
6. Commit canonical data + projections + manifest in a single SQLite transaction; same-path content changes delete the previous document atomically and increment `Document.version`, then stale vectors/artifacts of the old version are cleaned. Same-path/same-content metadata-only changes keep documentId/version and update `userMetadata`. Staged bytes are removed only after the job's `completed` state is successfully persisted (including per-file failures/unsupported partial reports) and retained when completion persistence loses the lease/owner or on job failure/cancel for retry.
7. Persist queue progress/results/errors; `JobHandle.wait` exposes per-file reports or `JobError`.

Ingestion state is stored in `ingest_jobs` within the same SQLite database (schema v5). Job data is v2 `{ version: 2, force, entries: [{ sourceKey, readPath, filename, mimeType?, metadata, staged }] }`; legacy v1 `{ version: 1, paths, force }` jobs are still parsed and normalized into entries. Job data stores paths, staging paths, logical source keys, and user metadata (never file bytes or secrets; hosts must not place secrets in metadata). The internal worker handles single-active jobs, leases/heartbeats, stalled recovery, attempts/backoff, cancellation, retry, and retention without user-managed queues or workers. `deleteDocuments` shares the `.ingest.lock` write lock with ingestion and `repairIndex`.

## Configuration boundaries

`RagConfig` is strict; unknown fields are rejected.

- `dataDir`, optional `language`.
- `embedding` (required): `endpoint`, `model`, optional secrets, batch/timeout/normalize, `maxInputChars`, `queryPrefix`, `documentPrefix`. Query/document requests send `prefix + text.slice(0, maxInputChars)` (original text is truncated before prepending; the prefix does not count toward the limit).
- `mineru` or injected `deps.parser`.
- `qdrant` or injected `deps.vectorStore`.
- Optional `rerank`: `endpoint`, optional secrets, optional `model`, timeout/candidate/text limits.
- `retrieval`: `topK`, `maxContextChars`, optional `rerank` default.
- `ingest`: `parseConcurrency`, `upsertBatchSize`.

Internal queue parameters, projection budgets, RRF/neighbor policies, and HTTP retry policies are fixed library constants recorded in manifest metadata/versioning where relevant.

## Error and safety model

All errors extend `AyakaRagError` with a stable `code` and optional `cause`:

- `ConfigError`, `InvalidArgumentError`, `IndexNotReadyError`
- `ParserError`, `EmbeddingError`, `VectorStoreError`, `RerankError` (with `retryable` where applicable)
- `StorageError` (`sqlite_error`, `schema_mismatch`, `lock_error`, `lock_release_failed`, `artifact_error`), `JobError`, `RagLockedError`, `IngestLockedError`, `IngestCancelledError`
- `AyakaRagError("closed")` after `Rag.close()` (including during close drain)

Rules:

- Fail fast on invalid configuration/arguments, stale/mismatched indexes, lock conflicts, and closed instances.
- HTTP retries are bounded and limited to retryable transport/status failures; rerank failures surfaced to callers throw `RerankError`; aborted search signals surface `EmbeddingError`/`RerankError` with code `aborted` (not retried).
- `repairIndex` reports missing index as `IndexNotReadyError(index_missing)`, lock conflicts as `IngestLockedError`, stale hashes/counts/compatibility as `IndexNotReadyError(index_stale)`, a stale/damaged lexical projection as `IndexNotReadyError(projection_missing)` (checked before any vector-store access; repair never rebuilds FTS implicitly), missing `listPointRefs` or post-repair count mismatch as `VectorStoreError(operation_failed, retryable=false)`, and embedding dimension mismatches as `EmbeddingError(dimension_mismatch)`; unsupported vector stores fail fast rather than skipping verification.
- API keys, Authorization headers, and secrets are not written to logs/errors/reports/job data; error/log text is truncated and redacted. `Citation.source.uri` is `Document.sourcePath` (path input absolute local path; bytes input `memory:<filename>`; staging paths never exposed); hosts that surface citations externally own any path sanitization/mapping, and path inputs are not portable identifiers across data-dir moves.
- A single `Rag` instance owns a `dataDir` via `<dataDir>/.rag.lock`; a write lock (`<dataDir>/.ingest.lock`) serializes ingestion, document deletion, and `repairIndex`. Only single-host, single-writer use is supported.
- `close()` rejects new calls immediately and waits for active jobs and all in-flight operations (`search`, `status`, `deleteDocuments`, `repairIndex`) to finish before closing owned resources; searches without a signal may delay close.
- Schema migrations run in a transaction: v3 added `documents.version` and `idx_documents_source_path`, v4 added `documents.user_metadata_json`, and v5 added incremental projection/digest state and indices; databases newer than schema v5 fail fast with `StorageError(schema_mismatch)` and never downgrade automatically. Corrupt or invalid stored `documents.user_metadata_json` fails fast with `StorageError(schema_mismatch)`.

## Non-goals and limits

- No LLM/generation/`ask`/prompt/judge/query decomposition/query rewrite.
- No VL embedding, image vector collection, page-as-image, or automatic VLM captions.
- No table arithmetic/negative-evidence inference or data cleaning; raw table evidence is returned for the host/LLM to interpret.
- No built-in tool wrapper/`asTool`, MCP/HTTP/CLI service, framework binding, RBAC/multi-tenant routing, metadata query DSL, URL download/fetching (hosts download and pass bytes), distributed locking, or multi-host shared `dataDir`. Read-only tool descriptors are provided by the optional standalone `@ayaka-rag/tools` package rather than the core. Root package types do not export `Chunk`, `Page`, `Block`, `ImageAsset`, `IndexManifest`, `IndexProjectionInfo`, `RetrievedChunk`, `IngestEvent`, `AddDocumentsOptions`, or adapter SPI types (see `@ayaka-rag/core/adapters`); `JobHandle` is returned by `submitDocuments` only.
- Gated integration tests require externally supplied service URLs and are not part of the default test suite.
