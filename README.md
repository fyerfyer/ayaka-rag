# ayaka-rag

[![CI](https://github.com/fyerfyer/ayaka-rag/actions/workflows/ci.yml/badge.svg)](https://github.com/fyerfyer/ayaka-rag/actions/workflows/ci.yml)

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

## CI/CD

- `.github/workflows/ci.yml` is the authoritative quality gate on pushes to `main`, pull requests,
  and manual dispatch: Node `22.x` + `24.x` matrix on `ubuntu-latest`, frozen pnpm install,
  typecheck, lint, tests, build, and package verification.
- `.github/workflows/release.yml` runs on `v*` tags (or manual dispatch for a dry run): it
  re-verifies the package, packs the npm tarball as an artifact, and creates a GitHub Release
  attached to the tarball. Publishing to npm is intentionally not enabled yet.
- `./scripts/check.sh` remains a local convenience shortcut; it is not the CI gate.

## Scripts

```bash
pnpm install --frozen-lockfile   # lockfile: pnpm-lock.yaml
pnpm typecheck
pnpm lint
pnpm test
pnpm build
pnpm verify:package
./scripts/check.sh
AYAKA_INTEGRATION=1 pnpm test:integration   # optional, requires local MinerU/Qdrant/embedding
```

## License

MIT
