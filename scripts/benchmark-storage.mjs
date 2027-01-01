import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath, pathToFileURL } from "node:url";

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const distDir = path.resolve(scriptDir, "..", "dist");

async function importDist(relativePath) {
  return await import(pathToFileURL(path.join(distDir, relativePath)).href);
}

const { PROJECTION_CONFIG } = await importDist("config/index.js");
const { sha256Hex, utcNow } = await importDist("domain/ids.js");
const { LexicalIndex } = await importDist("indexing/lexical.js");
const { RetrievalPipeline } = await importDist("retrieval/pipeline.js");
const { inspectKbStatus } = await importDist("retrieval/status.js");
const { EvidenceStore } = await importDist("storage/evidence/index.js");
const { closeDatabase, openDatabase } = await importDist("storage/sqlite.js");

const DEFAULT_SIZES = [100, 1000, 10000];
const CHUNKS_PER_DOC = 10;
const EMBEDDING_DIMENSION = 4;
const CHUNKING_HASH = "benchmark-chunking-hash";
const CHUNKING = { strategy: "section_max", maxChars: 1800, maxEmbeddingChars: 12000 };

function parseSizes(argv) {
  const arg = argv.find((value) => value.startsWith("--sizes="));
  if (arg === undefined) return DEFAULT_SIZES;
  const sizes = arg
    .slice("--sizes=".length)
    .split(",")
    .map((value) => Number(value))
    .filter((value) => Number.isInteger(value) && value > 0);
  return sizes.length > 0 ? sizes : DEFAULT_SIZES;
}

function syntheticChunks(totalChunks) {
  const documentCount = Math.max(1, Math.ceil(totalChunks / CHUNKS_PER_DOC));
  const entries = [];
  let chunkIndex = 0;
  for (let documentIndex = 0; documentIndex < documentCount; documentIndex += 1) {
    const documentId = `doc-bench-${String(documentIndex).padStart(6, "0")}`;
    const sourceHash = sha256Hex(`source-${documentIndex}`);
    const document = {
      id: documentId,
      version: 1,
      sourcePath: `/synthetic/docs/${documentId}.pdf`,
      sourceHash,
      filename: `${documentId}.pdf`,
      title: `Synthetic Document ${documentIndex}`,
      pageCount: 1,
      parserVersion: "benchmark-parser",
      parserFingerprint: "benchmark-fingerprint",
      normalizerVersion: "2",
      createdAt: utcNow(),
      metadata: {},
      userMetadata: {},
    };
    const chunks = [];
    for (let local = 0; local < CHUNKS_PER_DOC && chunkIndex < totalChunks; local += 1) {
      const text = `synthetic alpha token chunk ${chunkIndex} lorem ipsum dolor sit amet`;
      const embeddingText = `embed ${initialWords(text)}`;
      chunks.push({
        id: `c-bench-${String(chunkIndex).padStart(6, "0")}`,
        documentId,
        chunkIndex: local,
        text,
        embeddingText,
        pageStart: 0,
        pageEnd: 0,
        sectionPath: ["Synthetic"],
        blockIds: [],
        chunkType: "text",
        contentHash: sha256Hex(text),
        tableId: null,
        cellIds: [],
        rowIndex: null,
        headerPath: [],
        unit: "",
        metadata: { chunkIndex: local },
      });
      chunkIndex += 1;
    }
    entries.push({ document, chunks });
  }
  return entries;
}

function initialWords(text) {
  return text.split(" ").slice(0, 6).join(" ");
}

function createQueryCounter(db) {
  const originalPrepare = db.prepare.bind(db);
  const counter = { prepareCalls: 0, statementExecutions: 0 };
  db.prepare = (sql) => {
    counter.prepareCalls += 1;
    const statement = originalPrepare(sql);
    return new Proxy(statement, {
      get(target, property, receiver) {
        const value = Reflect.get(target, property, receiver);
        if (
          property === "run" ||
          property === "get" ||
          property === "all" ||
          property === "iterate"
        ) {
          return (...args) => {
            counter.statementExecutions += 1;
            return value.apply(target, args);
          };
        }
        if (typeof value === "function") return value.bind(target);
        return value;
      },
    });
  };
  return {
    reset() {
      counter.prepareCalls = 0;
      counter.statementExecutions = 0;
    },
    snapshot() {
      return { ...counter };
    },
  };
}

function createPipelineDeps(entries) {
  const chunks = entries.flatMap((entry) => entry.chunks);
  const vectorStore = {
    name: "bench-vector",
    collection: "bench_chunks",
    ensureCollection: async () => {},
    upsert: async () => {},
    search: async (query) => {
      const count = Math.min(query.topK, 5, chunks.length);
      const hits = [];
      for (let index = 0; index < count; index += 1) {
        const chunk = chunks[index];
        hits.push({
          chunkId: chunk.id,
          vectorHash: sha256Hex(chunk.embeddingText),
          score: 0.9 - index * 0.01,
        });
      }
      return hits;
    },
    delete: async () => {},
    count: async () => chunks.length,
    close: async () => {},
  };
  const embedder = {
    embedQuery: async () => [1, 0, 0, 0],
  };
  return { chunks, vectorStore, embedder };
}

function percentile(sorted, fraction) {
  if (sorted.length === 0) return 0;
  const index = Math.min(sorted.length - 1, Math.floor(sorted.length * fraction));
  return sorted[index] ?? 0;
}

async function runSize(totalChunks) {
  const entries = syntheticChunks(totalChunks);
  const workDir = mkdtempSync(path.join(tmpdir(), "ayaka-rag-bench-storage-"));
  const dbPath = path.join(workDir, "ayaka.sqlite3");
  let db;
  try {
    db = openDatabase(dbPath);
    const queryCounter = createQueryCounter(db);
    const store = new EvidenceStore(db);
    const { chunks, vectorStore, embedder } = createPipelineDeps(entries);
    const config = {
      pages: [],
      blocks: [],
      tables: [],
      cells: [],
      chunking: CHUNKING,
      chunkingHash: CHUNKING_HASH,
      embedding: {
        model: "bench-embed",
        normalize: true,
        dimension: EMBEDDING_DIMENSION,
      },
      vectorStore: { name: vectorStore.name, collection: vectorStore.collection },
      projections: PROJECTION_CONFIG,
    };

    const commitTimes = [];
    queryCounter.reset();
    const commitStart = performance.now();
    for (const entry of entries) {
      const start = performance.now();
      store.commitDocument({
        ...config,
        document: entry.document,
        chunks: entry.chunks,
      });
      commitTimes.push(performance.now() - start);
    }
    const commitTotalMs = performance.now() - commitStart;
    const commitQueries = queryCounter.snapshot();
    const sortedCommit = [...commitTimes].sort((left, right) => left - right);

    const lexical = new LexicalIndex(db, { stopwords: new Set(["the"]) });
    queryCounter.reset();
    const statusStart = performance.now();
    const status = await inspectKbStatus({
      store,
      lexical,
      vectorStore,
      chunkingHash: CHUNKING_HASH,
      embedding: {
        model: "bench-embed",
        normalize: true,
        maxInputChars: 12000,
        queryPrefix: "",
        documentPrefix: "",
      },
      dataDir: workDir,
      language: "en",
    });
    const firstStatusMs = performance.now() - statusStart;
    const statusQueries = queryCounter.snapshot();
    if (status.state !== "ready") {
      throw new Error(`benchmark status expected ready, got ${status.state}`);
    }

    const pipeline = new RetrievalPipeline({
      store,
      lexical,
      vectorStore,
      embedder,
      embeddingModel: "bench-embed",
      embeddingNormalize: true,
      chunkingHash: CHUNKING_HASH,
      defaultTopK: 5,
      defaultMaxContextChars: 14000,
    });
    queryCounter.reset();
    const searchStart = performance.now();
    const firstSearch = await pipeline.search("alpha");
    const firstSearchMs = performance.now() - searchStart;
    const searchQueries = queryCounter.snapshot();

    const deleteTimes = [];
    queryCounter.reset();
    const deleteStart = performance.now();
    for (const entry of entries) {
      const start = performance.now();
      store.deleteDocuments([entry.document.id]);
      deleteTimes.push(performance.now() - start);
    }
    const deleteTotalMs = performance.now() - deleteStart;
    const deleteQueries = queryCounter.snapshot();
    const sortedDelete = [...deleteTimes].sort((left, right) => left - right);

    return {
      chunks: chunks.length,
      documents: entries.length,
      chunksPerDoc: CHUNKS_PER_DOC,
      commit: {
        totalMs: commitTotalMs,
        avgMs: commitTotalMs / entries.length,
        firstMs: commitTimes[0] ?? 0,
        lastMs: commitTimes[commitTimes.length - 1] ?? 0,
        p50Ms: percentile(sortedCommit, 0.5),
        p95Ms: percentile(sortedCommit, 0.95),
        prepareCalls: commitQueries.prepareCalls,
        statementExecutions: commitQueries.statementExecutions,
      },
      delete: {
        totalMs: deleteTotalMs,
        avgMs: deleteTotalMs / entries.length,
        p50Ms: percentile(sortedDelete, 0.5),
        p95Ms: percentile(sortedDelete, 0.95),
        prepareCalls: deleteQueries.prepareCalls,
        statementExecutions: deleteQueries.statementExecutions,
      },
      firstStatus: {
        state: status.state,
        ms: firstStatusMs,
        prepareCalls: statusQueries.prepareCalls,
        statementExecutions: statusQueries.statementExecutions,
      },
      firstSearch: {
        ms: firstSearchMs,
        hits: firstSearch.hits.length,
        context: firstSearch.context.length,
        prepareCalls: searchQueries.prepareCalls,
        statementExecutions: searchQueries.statementExecutions,
      },
    };
  } finally {
    if (db?.open) closeDatabase(db);
    rmSync(workDir, { recursive: true, force: true });
  }
}

const sizes = parseSizes(process.argv.slice(2));
console.log(
  "ayaka-rag storage benchmark (synthetic, local real SQLite; not a service-level metric)",
);
console.log(
  "chunks documents chunks/doc commitTotalMs commitAvgMs commitP50Ms commitP95Ms commitLastMs commitPrep commitExec deleteTotalMs deleteAvgMs deletePrep deleteExec firstStatusMs statusExec firstSearchMs searchExec searchHits",
);
try {
  for (const size of sizes) {
    const result = await runSize(size);
    console.log(
      [
        result.chunks,
        result.documents,
        result.chunksPerDoc,
        result.commit.totalMs.toFixed(1),
        result.commit.avgMs.toFixed(3),
        result.commit.p50Ms.toFixed(3),
        result.commit.p95Ms.toFixed(3),
        result.commit.lastMs.toFixed(3),
        result.commit.prepareCalls,
        result.commit.statementExecutions,
        result.delete.totalMs.toFixed(1),
        result.delete.avgMs.toFixed(3),
        result.delete.prepareCalls,
        result.delete.statementExecutions,
        result.firstStatus.ms.toFixed(1),
        result.firstStatus.statementExecutions,
        result.firstSearch.ms.toFixed(1),
        result.firstSearch.statementExecutions,
        result.firstSearch.hits,
      ].join(" "),
    );
  }
  console.log(
    "note: per-commit time should stay roughly flat as total corpus chunks grow; prepareCalls counts distinct SQL preparation (statement cache misses), statementExecutions counts executed statements; counters are lower bounds because statements cached during open/migration are not wrapped.",
  );
} catch (error) {
  console.error("storage benchmark failed:", error);
  process.exitCode = 1;
}
