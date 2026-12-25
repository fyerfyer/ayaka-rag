# ayaka-rag Testing

- 更新：2026-12-25（Slice 1a 收口强化）

## 1. 测试分层

- **unit**（`tests/unit/*.test.ts`）：纯函数/单模块；真实 Node crypto/fs 临时目录、真实 `better-sqlite3` 临时/内存库；只注入 fake 网络/外部端口。真实集成测试输入包含 `tests/fixtures/mineru/tiny.pdf`。
- **integration（默认运行）**：`tests/integration/fake-e2e.test.ts` 使用真实 SQLite + 本地 HTTP fake embedding server（真实 fetch）+ fake Parser/VectorStore 跑 `Rag.open → addDocuments → status → search → close`；不 mock 项目内模块。
- **integration（gated）**：`tests/integration/*.integration.test.ts` 仅在 `AYAKA_INTEGRATION=1` 运行；访问本地 MinerU/Qdrant/embedding；不可用时 skip 并记录原因；Qdrant 使用随机临时 collection `ayaka_it_<uuid>` 并在 finally 清理，不触碰已有集合。
- **static/fixtures**：`tests/fixtures/` 静态样例（`mineru-structured-content.json`、`table-html.html`、`table-markdown.md`、`lexical-cases.json`、`retrieval-cases.json`、`mineru/tiny.pdf`，无 Python 依赖）；`tests/unit/generic-boundaries.test.ts`、`no-llm-deps.test.ts`、`scope-guards.test.ts`、`package-deps.test.ts` 守卫依赖/边界/范围。
- **2026-12-25 新增覆盖**：embedding endpoint/http(s) 校验与 index 重复/越界/缺省负路径（`embeddings.test.ts`/`config.test.ts`）、`Rag.open(config, deps)` 注入/互斥/非对象 deps/旧字段拒绝/close 所有权与 open 失败不误关注入 adapter（`config.test.ts`/`rag-facade.test.ts`）、exact phrase（含忽略 stopword）与并发重叠/无 unhandled rejection/dense 顺序（`lexical.test.ts`/`retrieval-pipeline.test.ts`）、stopwords 开源元数据/NOTICE/连续中文 stopword 过滤/Han 扩展字符及资源缺失元数据/语言不匹配/空列表负路径（`resources.test.ts`/`text-tokens.test.ts`）、迁移版本/回滚/未来版本（`sqlite-store.test.ts`）、共享 index-compat 纯检查含 dimension 校验（`index-compat.test.ts`）；`verify-package` 检查打包产物包含 `dist/resources/THIRD_PARTY_NOTICES.md`。

## 2. 命令与 CI 门禁

- **权威门禁**：`.github/workflows/ci.yml` 在 push `main`、PR 到 `main`、手动触发时运行；`ubuntu-latest` 上 Node `22.x` / `24.x` 矩阵，执行 frozen pnpm install → typecheck → lint → test → build → verify:package。默认 CI 不运行依赖本地服务的 gated integration tests。
- **CD**：`.github/workflows/release.yml` 在 `v*` tag 触发（`workflow_dispatch` 为不创建 Release 的 dry-run）：验证/构建/`pnpm pack` 上传 tarball artifact；tag 时创建 GitHub Release 并附带 `.tgz`；暂不发布 npm。
- **本地入口**：`./scripts/check.sh` 只是本地便捷快捷方式，不替代 CI；运行环境 pnpm 版本由 `package.json` 的 `packageManager` 固定；pnpm 10 构建脚本配置：`onlyBuiltDependencies: ["esbuild"]`、`ignoredBuiltDependencies: ["better-sqlite3"]`（better-sqlite3 13.2 自带预编译二进制、无需 node-gyp 编译）。

```bash
pnpm install --frozen-lockfile    # 当前 lockfile 为 pnpm-lock.yaml
pnpm typecheck
pnpm lint
pnpm test                         # unit + fake-e2e + static（不含 gated integration）
pnpm build
pnpm verify:package               # npm pack -> 解包 -> 加载 dist/resources + NOTICE + 注入 fake adapters 打开 Rag（deps 第二参数）
./scripts/check.sh                # 本地便捷入口：上述检查串联
AYAKA_INTEGRATION=1 pnpm test:integration   # 可选；需要本地 MinerU/Qdrant/embedding
```

当前依赖说明：运行时 8 个（`better-sqlite3`、`@qdrant/js-client-rest`、`zod`、`cheerio`、`marked`、`uuid`、`p-retry`、`p-map`）；开发 `typescript@7.1.2`、`vitest@5.1.2`、`vite@7.3.7`（经 `pnpm.overrides` 固定 `rollup@4.68.0`/`esbuild@0.28.2` 以适配本机离线 store）、`@biomejs/biome@2.5.15`、`@types/better-sqlite3`、`@types/node`。

## 3. 测试可信度纪律

- 断言行为/不变量（ID/顺序/预算/citation 字段/错误类型/回滚），不测私有实现或 mock 调用次数（外部副作用不变量如“skip 时不调用 parser/embed”除外）。
- 负路径必须存在：配置缺失、空 query、非法 topK/filters、无索引、stale hash/projection、Qdrant count 不一致/不可用、Parser 4xx/5xx/超时/无效输出/cache 损坏、Embedding 4xx/429/5xx/超时/非法响应/维度不符/abort、向量清理失败、SQLite commit 回滚、关闭后调用。
- 禁止全 skip 通过：默认套件必须实际执行断言；gated integration 的 skip 在交付报告中单列。
- 临时目录/内存库/独立 collection 隔离；`afterEach`/`finally` 清理；不使用固定 sleep 等异步（p-retry 测试用注入的 retry 延迟或 fake timers）。
- 破坏实验：实现后抽样改坏 RRF 公式、CJK 投影、Context 预算/去重、manifest 事务/stale 检查、citation pages、并发限流/UUID，确认对应测试失败并记录。
