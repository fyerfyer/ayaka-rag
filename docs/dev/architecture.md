# ayaka-rag Architecture

- 更新：2026-12-25（Slice 1a 收口强化）
- 范围：Slice 1a（最小 TypeScript 检索库）
- 相关文档：`docs/dev/design/slice1a-minimal-rag.md`、`docs/dev/error-model.md`、`docs/dev/testing.md`、`docs/dev/decisions/`

## 1. 定位

`ayaka-rag` 是一个 evidence-first、纯检索、无 LLM 的 TypeScript 库（Node.js 22.12+，ESM）。核心负责：把文档解析为 canonical evidence、持久化到 SQLite、构建 FTS5 word BM25 与 Qdrant dense 可重建投影、执行规则查询/融合/预算上下文选择，并返回带稳定 citation 锚点的结构化 `SearchResult`。核心不生成答案，不提供 Tool/MCP/HTTP 包装；宿主/Agent 自行使用或包装结果。

## 2. 分层与模块

```text
src/index.ts                  公共导出（Rag、配置/模型/错误/Parser/VectorStore 类型）
src/client.ts                 Rag 门面：open(config, deps?)/addDocuments/search/status/close（薄装配与生命周期）
src/config.ts                 RagConfig Zod 校验（纯数据）、默认值、secret 解析、deps 注入校验
src/models.ts                 canonical/evidence/citation/ingest/status 类型与 ID/hash 工具
src/errors.ts                 AyakaRagError 层次（Config/InvalidArgument/IndexNotReady/Parser/Embedding/VectorStore/Storage）
src/resources.ts              包内语言/停用词资源加载与元数据校验（resources/）

ingestion/
  parsers/types.ts            Parser 接口（本项目类型）
  parsers/mineru.ts           MinerUAdapter：HTTP upload/task/poll/download、raw cache、p-retry、错误翻译
  normalizer.ts               MinerU structured_content/middle_json → canonical（cheerio/marked 表格）
  tables.ts                   HTML/Markdown 表格 → 网格（rowSpan/colSpan/isHeader/headerRows/Cols）
  engine.ts                   IngestionEngine：发现/去重/并发解析/chunk/embed/upsert/事务提交/报告
                              （提交前兼容性检查复用 storage/index-compat）

storage/
  sqlite.ts                   better-sqlite3 打开、WAL/PRAGMA、事务封装、FTS 投影重建、canonicalJson
  migrations.ts               内嵌 TS 迁移 {version, sql}[] + PRAGMA user_version（SCHEMA_VERSION=1）
  rows.ts                     SQL row 类型与 canonical 映射/JSON 列校验
  manifest.ts                 IndexManifest 解析/读取/写入
  index-compat.ts             单一索引兼容性纯检查（model/normalize/dimension/vectorStore/chunking/lexical）
  evidence-store.ts           canonical CRUD、过滤、hash、commitDocument 原子提交编排
  artifacts.ts                source/asset 原子文件写入、parse cache 目录

indexing/
  chunking.ts                 section_max 文本 chunk（标题路径前缀、Intl.Segmenter 句切分）
  lexical.ts                  FTS5 word BM25 投影构建/校验、OR 词项搜索、exact 短语搜索（注入 Db）
  embeddings.ts               EmbeddingClient（OpenAI-compatible 完整 endpoint、p-retry、index 校验）
  vectorstores/types.ts       VectorStore 接口
  vectorstores/qdrant.ts      QdrantVectorStore（uuid v5、payload、filter、错误翻译）

text/
  lexical-tokens.ts           NFKC/lower + CJK 重叠 bigram 投影、查询侧 CJK stopword 分段过滤、去重
  normalize.ts                normalizePhrase/normalizeText
  identifiers.ts              exact identifier 提取（URL/DOI/UUID/email/code/IP，自研领域规则）

query/rules.ts                analyzeQuery（semantic | exact_identifier）
retrieval/
  fusion.ts                   加权 RRF（k=60）
  context.ts                  精简 ContextBuilder（去重 + chunk/char 预算 + 首条截断）
  pipeline.ts                 RetrievalPipeline：索引就绪校验→（embedding 与 lexical/exact 重叠）→dense→RRF→Evidence→Context

resources/
  languages/{en,zh}.json      通用标题前缀 + stopwordsFile 指针（无业务语料字符串）
  stopwords/{en,zh}.json      stopwords-iso（MIT）vendor 数据 + source/sourceUrl/license/upstreamVersion
  THIRD_PARTY_NOTICES.md      第三方数据归属与许可声明
```

依赖方向：`client` → `ingestion`/`retrieval`/`storage`/`indexing`/`config`；`retrieval` → `storage`/`indexing`/`query`/`text`/`models`；`ingestion` → `storage`/`indexing`/`text`/`models`；`storage` 不依赖网络/parser/embedding（`index-compat` 只依赖 models/errors/lexical 常量）；`indexing/lexical` 直接依赖 `Db` 而非 `EvidenceStore`；`models`/`errors` 无业务依赖；核心不 import Qdrant SDK 类型（只在 `vectorstores/qdrant.ts` adapter 内）。

## 3. 事实源与投影

- **SQLite（`<dataDir>/ayaka.sqlite3`，WAL）是唯一事实源**：`documents/pages/blocks/tables/table_cells/chunks` + `index_manifest` + `lexical_projection_meta`。
- **Schema 版本**：`PRAGMA user_version` 记录版本（当前 `SCHEMA_VERSION=1`），打开时由 `storage/migrations.ts` 在事务中按序迁移；数据库版本高于代码支持版本时 fail fast 抛 `StorageError(code="schema_mismatch")`，不自动降级。旧 v0 已建表库通过 v1 的 `IF NOT EXISTS` SQL 幂等升级。
- **可重建投影**：`chunks_fts_word`（FTS5 word BM25）、Qdrant dense collection（payload 仅轻量元数据，正文从 SQLite 读取）。
- `commitDocument` 在单个 SQLite 事务内写入文档/块/表/单元格/chunks、重建 FTS 投影与 meta、更新 manifest（`indexVersion`），保证搜索不会看到半提交文档；写入前通过 `storage/index-compat.ts` 校验已有 manifest 与当前 embedding/vectorStore/chunking/lexical 配置一致，不一致显式 `IndexNotReadyError(index_stale)`。
- Qdrant 使用内容寻址 point ID `uuidv5(namespace, "${documentId}:${chunkId}:${vectorHash}")`，其中 `vectorHash = sha256(chunk.embeddingText)`（覆盖 title/sectionPath/text 的 dense 输入），payload 带 `vector_hash`；任意 upsert 批次或 SQLite commit 失败时 engine 删除本次已成功 upsert 的新点，旧 canonical/旧向量点保持可读；成功后删除旧内容点，失败显式抛 `VectorStoreError(code="cleanup_failed")`。Dense hit 若指向 canonical 缺失的 chunk 抛 `IndexNotReadyError(index_stale)`；`vector_hash` 与 canonical `sha256(embeddingText)` 不匹配的孤儿点被忽略。
- 不实现跨 SQLite/Qdrant 分布式事务/双版本蓝绿/自动重建命令。

## 4. 数据流

入库：`Rag.addDocuments` → `IngestionEngine` 发现/去重 → `p-map` 有界并发 `Parser.parse` → `chunkBlocks` → `EmbeddingClient.embed` → `QdrantVectorStore.ensureCollection/upsert` → `EvidenceStore.commitDocument`（SQLite 单事务 + FTS + manifest）→ `IngestReport`。逐文件 `ParserError` 记 failed 继续；`EmbeddingError`/`VectorStoreError`/`StorageError` 中止并抛出。

查询：`Rag.search` → 参数校验 → 索引就绪校验（manifest/hash/共享 index-compat/投影/count）→ `analyzeQuery` → 先发起 query embedding HTTP 请求，等待期间同步执行 lexical OR 搜索与可选 exact 短语搜索 → await embedding 并校验维度 → Qdrant dense 搜索（依赖 query vector，保持串行）→ RRF → materialize canonical chunks → `buildContext` → `SearchResult{contractVersion:"1", query, indexVersion, hits, context}`。`exact_lexical` 使用 `prepareLexicalText` token 连续序列的 FTS phrase 匹配（不做 stopword 过滤），避免只共享单个 token 的误命中；无 LLM/Generation/Tool 包装。

## 5. 不变量

1. embedding 配置必需且使用完整 `endpoint`（http/https URL）；`Rag.open` 配置非法/缺失/互斥 fail fast，且 `open` 不联网、不隐式建索引；注入 adapter 只在成功 open 后归 `Rag` 所有并由 `close()` 关闭，open 失败只清理内部创建资源。
2. 搜索不隐式重建；索引缺失/过期抛 `IndexNotReadyError`；Qdrant 不可用抛 `VectorStoreError`；`status()` 在空库且 vector store 不可用时返回 `not_ready`。
3. canonical citation 只来自 SQLite 真实记录；`hits`/`context` 携带完整 `citation`、`content`、`rank`、`scores`。
4. Slice 1a 只索引文本 block chunk；表格仅 canonical 存储（`Table/TableCell`），不 chunk/索引/查询。
5. 无 LLM/Agent/Generation 依赖；语言差异只在 `resources/`；运行时不读取数据集/gold/questionType/领域词；stopwords 数据来自 stopwords-iso（MIT）并保留来源/许可/NOTICE；CJK 查询 stopword 过滤只影响 query 侧，文档 bigram 投影不变。
6. 外部库优先：`better-sqlite3`、`@qdrant/js-client-rest`、`zod`、`cheerio`、`marked`、`uuid`、`p-retry`、`p-map`；不造插件注册表/队列/框架适配；不引入 SQLite 迁移框架。

## 6. 当前范围与后续

Slice 1a 不含：Slice 1b（Redis/BullMQ/worker/`submitDocuments`）、Slice 2（table_row/cell/schema 投影、decomposition、table math、negative evidence、page/neighbor expansion、rerank）、多模态/Figure、Wiki/notes/links/HyDE/agentic、CLI/HTTP/MCP/Tool 包装。后续切片在现有单一路默认管线上扩展，不预埋死代码；schema 变更必须追加新的内嵌 migration。
