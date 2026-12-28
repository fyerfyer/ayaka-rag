# ayaka-rag

[![CI](https://github.com/fyerfyer/ayaka-rag/actions/workflows/ci.yml/badge.svg)](https://github.com/fyerfyer/ayaka-rag/actions/workflows/ci.yml)

轻量、可嵌入的 TypeScript RAG SDK（evidence-first）。

- 默认解析器：MinerU HTTP（`MinerUAdapter`）
- 向量检索：Qdrant dense（`QdrantVectorStore`）
- 词法检索：SQLite FTS5 word BM25（`better-sqlite3`）
- 结构化证据：表格原始文本投影为 `table_schema/table_row/table_cell` chunks（结构 header paths，不做数值/货币/单位/scale 清洗）；图片 caption/description 按 `inline_neighbor` 绑定到同页同 section 文本 chunk 或生成独立 `image` chunk，Citation 可带 media/figure 元数据
- 可选 Rerank：TEI-style HTTP `/rerank`；配置 `rerank.endpoint` 后默认启用，可按配置或每查询关闭；运行期失败经有界重试后抛公开 `RerankError`（fail fast，不静默降级）
- Embedding：OpenAI-compatible HTTP endpoint（必需，配置完整 `endpoint` URL）
- 入库任务：完全自动的内部 SQLite 持久任务层（`<dataDir>/ayaka.sqlite3` 的 `ingest_jobs` 表，schema v2）+ 首次 `submitDocuments()` 懒启动的进程内 worker；无需额外服务
- 单 dataDir 单活实例：`Rag.open` 持有独占 `<dataDir>/.rag.lock`，冲突抛 `RagLockedError`
- 无 LLM / 无生成 / 无 Tool 包装：`search()` 返回带 citation 的结构化 `SearchResult`（`CONTRACT_VERSION="2"`），宿主/Agent 自行决定展示或包装方式

## 用法

```ts
import { Rag } from "ayaka-rag";

const rag = await Rag.open({
  dataDir: "./kb",
  language: "en",
  embedding: {
    endpoint: "https://embedding.example.com/v1/embeddings",
    model: "bge-m3",
  },
  mineru: { baseUrl: "https://mineru.example.com" },
  qdrant: { url: "https://qdrant.example.com", collection: "ayaka_chunks" },
  // 可选：配置后默认启用 rerank；retrieval.rerank=false 可全局关闭
  rerank: {
    endpoint: "https://rerank.example.com/rerank",
    timeoutMs: 5000,
    maxCandidates: 30,
    maxTextChars: 4000,
  },
  retrieval: { topK: 10, maxContextChars: 14_000, rerank: true },
});

try {
  // 自动生成内部 job id；无需配置/启动 worker
  const handle = await rag.submitDocuments(["docs/"], {
    // force: false,
  });

  const report = await handle.wait({
    timeoutMs: 60_000,
    onProgress: (progress) => console.log(progress.stage, progress.percent),
  });
  console.log(report.total, report.ingested, report.skipped, report.failed);

  const result = await rag.search("what is the refund policy?", {
    topK: 5,
    // 每查询可关闭 rerank（false）或显式要求（true；未配置/全局禁用会抛 InvalidArgumentError）
    // rerank: false,
    // 可选轻量观测回调：每阶段完成时收到最小事件；回调抛错被隔离，不影响搜索
    onTrace: (event) => {
      if (event.status === "error") console.warn(event.stage, event.code);
    },
  });
  console.log(result.hits, result.context);
} finally {
  // 显式优雅关闭：等待当前 active job 完成/落盘、释放实例锁与本地资源
  await rag.close();
}
```

`Rag.open` 只做本地打开/校验（配置、SQLite 迁移、adapter 构造与 `.rag.lock` 获取），不联网、不启动 worker、不创建定时器。首次 `submitDocuments()` 才会懒启动内部 worker 并持久化任务；用户只需调用 `submitDocuments()` 与 `JobHandle.wait()/snapshot()/cancel()/retry()`，无需也不能显式管理 worker。任务自动 ID 形如 `job-<uuid>`；`submitDocuments(paths, { force? })` 不接受自定义任务 ID。

`Rag.close()` 幂等地停止认领新任务、等待 active job 完成/落盘、拒绝等待中的 `wait()` 为 `JobError(code="queue_closed")`，随后关闭内部队列/adapters/SQLite 并释放 `.rag.lock`。宿主负责在 `SIGINT`/`SIGTERM` 时显式调用 `rag.close()`；库不注册进程退出自动钩子，也不提供 force 关闭。关闭后调用 `Rag` 或 `JobHandle` 方法会抛 `AyakaRagError(code="closed")`。

同一 `dataDir` 同时只允许一个存活的 `Rag` 实例：第二次 `Rag.open` fail fast 抛 `RagLockedError(code="rag_locked", owner?)`；`rag.close()` 后释放锁并可重新打开。同主机死 PID 的残留锁可回收；异主机或损坏锁拒绝抢占。引擎写锁 `<dataDir>/.ingest.lock` 独立保留。详见 [docs/user/queue.md](docs/user/queue.md)。

## 注入 adapters（测试 / 自定义运行时）

Adapter 实例作为 `Rag.open` 的第二个参数传入（不在 `RagConfig` 中）。注入时对应 `mineru`/`qdrant` 配置必须省略；注入 adapter 的所有权在成功 open 后转移给 `Rag`，由 `rag.close()` 关闭。

```ts
const rag = await Rag.open(
  {
    dataDir: "./kb",
    embedding: { endpoint: "https://embedding.example.com/v1/embeddings", model: "bge-m3" },
  },
  { parser, vectorStore },
);
```

## 配置边界

`RagConfig` 只包含 RAG 参数：`dataDir`、`language`、`embedding`、`mineru`、`qdrant`、`rerank`（`endpoint` 必需为合法 http/https URL；`apiKey`/`apiKeyEnv` 互斥；`timeoutMs` 默认 5000；`maxCandidates` 默认 30，范围 1..100；`maxTextChars` 默认 4000）、`retrieval`（`topK` / `maxContextChars` / `rerank`）与 `ingest`（仅 `parseConcurrency` / `upsertBatchSize`）。`retrieval.rerank` 有 rerank 配置时默认 true，否则 false；未配置 `rerank` 却设置 `retrieval.rerank: true` 会在 `Rag.open` 前抛 `ConfigError(code="invalid_config")`，不创建数据目录/锁/数据库。未知配置字段（包括已移除的队列/外部服务/worker 配置等）会被严格拒绝并抛 `ConfigError(code="invalid_config")`。内部队列使用固定默认参数（attempts / backoff / lease / stalled / retention / poll 间隔），不作为公开配置项暴露。

Rerank 启用时若 HTTP 408/429/5xx、超时或网络错误经有界重试（最多 2 次重试）后仍失败，或响应非法，会直接抛出公开导出的 `RerankError`（含 `code`/`retryable`/`status?`/`attempts`），不返回降级结果；`search` 的 `onTrace`（若提供）会在抛出前收到 `stage: "rerank", status: "error"` 事件。`SearchResult`/`KBStatus` 不包含 `trace`/`derived`/`projectionStats`/`rerankFallback`/`fallbacks` 字段。旧索引（缺少/不匹配 `manifest.projections` 或旧 `chunkingHash`）会显式 `IndexNotReadyError(index_stale)`，需要重新入库；SQLite schema 仍为 v2。

## CI/CD

- `.github/workflows/ci.yml` 是 `push main`、PR、手动触发的权威门禁：Node `22.x` + `24.x` 矩阵，frozen pnpm install → typecheck → lint → tests → build → package 验证。
- `.github/workflows/release.yml` 在 `v*` tag 触发（`workflow_dispatch` 为 dry-run）：完整验证、`pnpm pack` 上传 tarball artifact 并创建附带 tarball 的 GitHub Release；暂未启用 npm publish。
- `./scripts/check.sh` 只是本地便捷入口，不替代 CI。

## Scripts

```bash
pnpm install --frozen-lockfile
pnpm typecheck
pnpm lint
pnpm test
pnpm build
pnpm verify:package
./scripts/check.sh

# 本地 fixture 微基准（无外部服务；输出 JSON，可选 --out <file>）
pnpm build && node scripts/benchmark.mjs

# 可选 gated 集成测试（真实 MinerU / Qdrant / embedding 服务可用时）
AYAKA_INTEGRATION=1 pnpm test:integration
```

运行时：Node `>=22.12.0`，pnpm `10.26.1`；运行时依赖 8 项（`better-sqlite3`、`@qdrant/js-client-rest`、`cheerio`、`marked`、`uuid`、`p-retry`、`p-map`、`zod`），无 LLM/Agent 框架依赖。

## 文档

- 架构概览：`docs/ARCHITECTURE.md`
- 用户文档：`docs/user/queue.md`

## License

MIT
