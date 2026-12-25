# ADR 2026-12-24 — Slice 1a 运行时、存储与外部库选型

- 状态：accepted
- 关联：`docs/dev/design/slice1a-minimal-rag.md`、`docs/dev/error-model.md`

## 决策

1. **运行时**：Node.js >=22.12，TypeScript 7.1 strict，ESM，`tsc` 输出 `dist/`（不引入 bundler）；资源 JSON 随构建复制到 `dist/resources/`。
2. **SQLite**：`better-sqlite3@13.2.0`（本机实测 SQLite 3.54.1、FTS5=1、WAL/事务可用）；不使用仍带实验警告的 `node:sqlite`。词法固定 SQLite FTS5 word BM25（`porter unicode61` + CJK bigram 投影，k1=1.2/b=0.75 内置），不实现 trigram/Qdrant BM25。
3. **向量库**：官方 `@qdrant/js-client-rest@1.21.0`，仅 dense + 轻量 payload；Qdrant 只作可重建投影，SQLite 为事实源；UUIDv5 用 `uuid` 包，固定 namespace 与内容寻址 name `${documentId}:${chunkId}:${vectorHash}`（`vectorHash = sha256(embeddingText)`，payload 含 `vector_hash`），避免失败 upsert/commit 覆盖旧向量点。
4. **外部库优先**：`zod` 配置校验、`cheerio` HTML 表格、`marked` Markdown 表格、`p-retry` HTTP 重试、`p-map` 解析并发、`vitest` 测试、`@biomejs/biome` lint/format；只保留少量领域纯逻辑（RRF、CJK FTS5 投影、精简 ContextBuilder、exact identifier 提取）。
5. **无 Python parity**：旧 `fyer-rag-system` 仅作历史研究/消融结论参考，不参与构建/测试；不移植 2.4k 行 ContextBuilder、复杂 query planner 或旧 normalizer 数值/单位规则；使用 TS-native 静态 fixtures 与行为测试。
6. **单一默认管线，无 preset/profile**：Slice 1a 固定 dense + lexical + exact + RRF + 精简文本 ContextBuilder；表格仅 canonical 存储，表格投影/rerank/结构化路由留 Slice 2。
7. **无 `asTool()`/Tool 包装**：核心只返回结构化 `SearchResult`；Tool/MCP/框架包装由宿主/Agent 负责。
8. **Manifest 存 SQLite 单行 `index_manifest`**：与 chunks/FTS 同事务提交，不写独立 JSON manifest；避免半提交可见性。

## 后果

- 运行时依赖 8 个；新增依赖需评审。
- 搜索每次校验 hash 并调用 `vectorStore.count()`（正确性优先，性能优化留后续）。
- 表格/图片暂不可检索；纯表格文档报告 `no_chunks` 但保留 canonical，Slice 2 可建投影。
- 当前锁文件为 `pnpm-lock.yaml`；dev 依赖 `vite@7.3.7`、`@biomejs/biome@2.5.15` 与 `pnpm.overrides`（rollup/esbuild）适配本机离线 store。
