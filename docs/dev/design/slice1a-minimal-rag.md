# Design — Slice 1a 最小检索库（模块契约摘要）

> **2026-12-26 Slice 1b/1c 后续变更**：本文档是 Slice 1a 历史模块设计，已被后续切片部分取代：公开 `Rag.addDocuments` 已移除，入库改为 `Rag.submitDocuments()` + 内部自动 SQLite 持久队列 worker + `JobHandle`（不再有公开 worker/队列配置/CLI/自定义任务 ID）；`AddDocumentsOptions` 不公开导出，公开进度为 `JobProgress`；`SCHEMA_VERSION` 升级为 2（migration v2 新增 `ingest_jobs` 表，Slice 1c 不变）；新增单 dataDir 实例锁 `.rag.lock`；canonical/evidence/citation/search 契约与检索行为保持不变。现行总体设计/模块设计见 `docs/dev/design/sdk-design.md`、`docs/dev/design/ingest-queue.md` 与 ADR `docs/dev/decisions/2026-12-26-slice1c-sdk-slimming.md`，以下保留历史记录。

- 状态：已实现（2026-12-24）；2026-12-25 收口强化（配置 endpoint、adapter deps 注入、exact phrase、并发重叠、资源开源化、storage 拆分与迁移）；2026-12-26 由 Slice 1b 扩展（见上方说明）
- 关联：`docs/dev/architecture.md`、`docs/dev/error-model.md`、`docs/dev/testing.md`

## 1. 公共契约

```ts
class Rag {
  static open(config: RagConfig, deps?: RagDependencies): Promise<Rag>;
  addDocuments(paths: string | string[], opts?: { force?: boolean; progress?: (e: IngestEvent) => void }): Promise<IngestReport>;
  search(query: string, opts?: { topK?: number; maxContextChars?: number; filters?: SearchFilters }): Promise<SearchResult>;
  status(): Promise<KBStatus>;
  close(): Promise<void>;
}
interface RagDependencies { parser?: Parser; vectorStore?: VectorStore; }
```

- 无 `asTool()`、无 `ask`/LLM/Generation、无 `preset`/profile、无队列 API。
- `RagConfig` 只含纯数据：`dataDir` 必填；`language` 默认 `"en"`（`"en"|"zh"`）；`embedding` 必填（`endpoint` 必填 http/https 完整 URL + `model` 等；`apiKey`/`apiKeyEnv` 互斥且 env 缺失 `ConfigError`）；`mineru.baseUrl` 在未注入 `deps.parser` 时必填；`qdrant.url` 在未注入 `deps.vectorStore` 时必填；`qdrant.collection` 默认 `"ayaka_chunks"`；`retrieval.topK=10`/`maxContextChars=14000`；`ingest.parseConcurrency=2`/`upsertBatchSize=256`。配置内出现 `parser`/`vectorStore` 实例或旧 `embedding.baseUrl`/`path` 字段被 strict schema 拒绝。
- 注入 `deps.parser` 与 `mineru` 配置互斥；注入 `deps.vectorStore` 与 `qdrant` 配置互斥（`ConfigError`）。
- `open()` 不联网、不隐式建索引；成功 open 后注入 adapter 归 `Rag` 所有并由 `close()` 关闭；open 失败只关闭内部创建的资源/DB，不关闭调用方注入 adapter；`search()` 不隐式重建；`close()` 幂等，关闭后调用抛 `AyakaRagError(code="closed")`。
- `status()`：本地空且 vectorStore 可用 → `empty`；空库且 vectorStore 不可用 → `not_ready`（`issues` 含 `vector store unavailable: ...`，`vectorStore.error` 记录）；一致 → `ready`；其余不一致 → `not_ready`。

## 2. 证据与 Citation（v1）

- `SearchResult { contractVersion:"1", query, indexVersion, hits, context }`；`hits` 为融合后 topK；`context` 为预算内子集（保留 hits 中 rank）。
- `EvidenceItem { citation, content, chunkType, rank, scores? }`；`scores = { fused, channels }`（dense/lexical/exact_lexical 原始分）。
- `Citation { id=chunkId, documentId, chunkId, title, source{uri,filename,contentHash,parserVersion?}, locator{pages(1-based),sectionPath,blockIds,tableId?,rowIndex?,cellIds?} }`；Slice 1a 文本 chunk 无 table/row/cell 字段。
- 所有字段来自 SQLite canonical 记录；不含答案/生成/prompt/marker 字段。

## 3. 存储与投影

- SQLite schema：`documents/pages/blocks/tables/table_cells/chunks/chunks_fts_word/lexical_projection_meta/index_manifest`；WAL、foreign_keys、busy_timeout 30000、synchronous NORMAL。
- Schema 迁移：`storage/migrations.ts` 内嵌 `{version, sql}[]`（`SCHEMA_VERSION=1`）+ `PRAGMA user_version`，事务按序迁移；未来版本/非法迁移列表抛 `StorageError(code="schema_mismatch")`；v0 旧库经 v1 `IF NOT EXISTS` 幂等升级。
- 模块拆分：`storage/rows.ts`（row/mapper/JSON 解析）、`storage/manifest.ts`（manifest 解析/读写）、`storage/index-compat.ts`（单一兼容性检查，供 engine/commitDocument/pipeline/status 复用）、`storage/evidence-store.ts`（canonical CRUD/哈希/commit 编排）；`LexicalIndex` 直接注入 `Db`。
- `chunks_fts_word`：`porter unicode61`；文档/query 侧 NFKC+lower，CJK 连续 Han 区段（`\p{Script=Han}`）重叠 bigram（单字 unigram），其他 Unicode 字母数字词；query 侧 stopword 过滤（仅 query），CJK 查询在 bigram 投影前用 `Intl.Segmenter("zh", word)` 按词过滤 stopword；BM25 权重全 1.0（SQLite 默认 k1=1.2/b=0.75）。
- `IndexManifest`：`indexVersion = stableHashWithLength(32, embedding.model, vectorStore.name, vectorStore.collection, corpusHash, chunkHash, denseTextHash, chunkingHash, dimension, "fts5_word_bm25", "porter unicode61")`；`commitDocument` 与 chunks/FTS/meta 同一事务写入 `index_manifest(id=1)`。
- 就绪校验：manifest/chunks 存在、corpus/chunk/denseText hash 匹配、共享 `index-compat`（model/normalize/dim、chunkingHash、vectorStore name/collection、lexical 配置）、projectionIssue、counts、`vectorStore.count()===chunks`；dense hit 若指向缺失 canonical chunk 抛 `IndexNotReadyError(index_stale)`，`vectorHash`（sha256(embeddingText)）不符的孤儿点被忽略；入库/commit 时同检查失败抛 `IndexNotReadyError(index_stale)` 不覆盖 manifest。

## 4. Adapter 契约

- `Parser`：`readonly name`、`supports/fingerprint/parse/close`；`ParseResult{title,pages,blocks,tables,cells,imageAssets,parserVersion,parserFingerprint,normalizerVersion,cacheHit?,metadata?}`。`MinerUAdapter` 走 `/v1/uploads`→`/v1/complete`→`/v1/tasks`→poll→`/v1/files/{id}/content`，支持 gzip、raw cache、`p-retry`、错误翻译 `ParserError`。
- `VectorStore`：`name/collection/ensureCollection/upsert/search/delete/count/close`（`upsert(records)` 无未使用 signal 参数）；`QdrantVectorStore` 使用官方 client、Cosine、UUIDv5（namespace `f8d0f6a4-2f6a-4f4f-9f6a-0f6a4f4f9f6a`，name `${documentId}:${chunkId}:${vectorHash}`，`vectorHash = sha256(embeddingText)`）、payload snake_case 含 `vector_hash`、filters（documentIds/pages/chunkTypes/excludeChunkTypes）、错误翻译 `VectorStoreError`。
- `EmbeddingClient`：向 `config.endpoint` 发送 `POST {model,input}`→`{data:[{index,embedding}]}`；截断/分批/归一化/校验；`data[].index` 必须为唯一整数且位于 `[0, batch.length-1]`（仅 batch=1 允许缺省 0；重复/越界/非整数/batch>1 缺省抛 `EmbeddingError(code="invalid_response")`）；`p-retry` 重试网络/超时/429/5xx；错误 `EmbeddingError`。

## 5. 检索逻辑

- Query rules（`src/query/rules.ts`）：仅识别 exact identifier（URL/DOI/UUID/email/分隔码/带 cue 紧凑码/IP；period 前缀/COVID-19 类不误判）；返回 `{queryType,useExactChannel,exactTerms,reason}`；空 query 抛 `InvalidArgumentError`。
- 检索调度：先完成索引就绪与 filters 校验/空过滤早退；发起 query embedding 请求后，在等待期间执行本地 lexical/exact 检索；await embedding 校验维度后再执行依赖向量的 dense 搜索（逻辑依赖保持串行）；同步 lexical 抛错时不会泄漏 embedding 未处理 rejection。
- 通道：`dense`（Qdrant，topK max(40, requested)）、`lexical`（FTS5 OR 词项，topK max(40, requested)）、`exact_lexical`（若 plan.useExactChannel：对 exactTerms 各用 `searchPhrase` 做 FTS phrase 匹配 topK 20；不做 stopword 过滤；按 chunkId 取最大 score 后按 score desc/chunkId asc 排序；weight 1.2）。
- RRF（`src/retrieval/fusion.ts`）：`Σ weight/(k+rank)`，k=60；权重 dense 1.0/lexical 1.0/exact_lexical 1.2；排序 score desc → dense rank（无则 Infinity）→ chunkId 字典序。
- ContextBuilder（`src/retrieval/context.ts`）：按 rank 顺序遍历，跳过空文本/重复 chunkId/规范化重复文本，限制 maxChunks=10、maxChars（默认 14000，可覆盖），首条超长截断并标 `truncated`；trace 记录 admitted/dropped/totalChars。无表/图/页/邻居/MMR/旧评分常量。
- Slice 1a 只 chunk 文本类 block（title/heading/text/list/code/footnote/formula）；表格/图片 block 不生成 chunk；纯表格文档 canonical 保存但报告 `skipped: no_chunks`。

## 6. 语言资源

- `resources/languages/{en,zh}.json`：`{language, version, genericTitlePrefixes, stopwordsFile}`；`genericTitlePrefixes` 只保留通用标题前缀（如 `table of contents`/`目录`），不含业务语料字符串。
- `resources/stopwords/{en,zh}.json`：vendor 自 stopwords-iso（`stopwords-en@0.3.0` / `stopwords-zh@0.4.0`，MIT），带 `source/sourceUrl/license/upstreamVersion` 元数据；导入时 NFKC/lower/去重并过滤不含 Unicode 字母的条目；`resources/THIRD_PARTY_NOTICES.md` 记录归属并随包分发。
- 加载：打包后从 `dist/resources/...` 读取；缺文件/损坏/元数据缺失/语言不匹配/stopwords 为空 → `ConfigError`。
