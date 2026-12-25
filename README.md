# ayaka-rag

Evidence-first minimal TypeScript retrieval library (Slice 1a).

- Default parser: MinerU HTTP (`MinerUAdapter`)
- Dense vectors: Qdrant (`QdrantVectorStore`)
- Lexical: SQLite FTS5 word BM25 (`better-sqlite3`)
- Embedding: OpenAI-compatible HTTP endpoint (required; full `endpoint` URL)
- No LLM / no generation / no tool wrapper: `search()` returns structured `SearchResult` with citations; host/Agent decides how to present or wrap it.

## Usage

```ts
import { Rag } from "ayaka-rag";

const rag = await Rag.open({
  dataDir: "./kb",
  language: "en",
  embedding: {
    endpoint: "http://127.0.0.1:8081/v1/embeddings",
    model: "bge-m3",
  },
  mineru: { baseUrl: "http://127.0.0.1:8002" },
  qdrant: { url: "http://127.0.0.1:6333", collection: "ayaka_chunks" },
});

const report = await rag.addDocuments(["docs/"]);
const result = await rag.search("what is the refund policy?", { topK: 5 });
console.log(result.hits, result.context);
await rag.close();
```

### Injecting adapters (tests / custom runtime)

Adapter instances are passed as the second argument to `Rag.open` (not inside `RagConfig`).
When injection is used, the corresponding `mineru`/`qdrant` config must be omitted; an injected
adapter's ownership transfers to the `Rag` instance on successful open and it is closed by
`rag.close()`.

```ts
const rag = await Rag.open(
  {
    dataDir: "./kb",
    embedding: { endpoint: "http://127.0.0.1:8081/v1/embeddings", model: "bge-m3" },
  },
  { parser, vectorStore },
);
```

## Scripts

```bash
pnpm install --frozen-lockfile   # 当前锁文件为 pnpm-lock.yaml
npm run typecheck
npm run lint
npm test
npm run build
node scripts/verify-package.mjs
./scripts/check.sh
AYAKA_INTEGRATION=1 npm run test:integration   # optional, requires local MinerU/Qdrant/embedding
```
