import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import os from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const distIndex = path.join(root, "dist", "index.js");
if (!existsSync(distIndex)) {
  console.error("dist/index.js is missing; run `pnpm build` first");
  process.exit(1);
}
const { Rag, RerankError } = await import(pathToFileURL(distIndex).href);

function parseArgs(argv) {
  const options = { out: null, samples: 8, failureSamples: 2 };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--out") {
      options.out = argv[index + 1] ?? null;
      index += 1;
    } else if (arg?.startsWith("--out=")) {
      options.out = arg.slice("--out=".length);
    } else if (arg === "--samples") {
      const parsed = Number.parseInt(argv[index + 1] ?? "", 10);
      if (Number.isInteger(parsed) && parsed > 0) options.samples = parsed;
      index += 1;
    } else if (arg === "--failure-samples") {
      const parsed = Number.parseInt(argv[index + 1] ?? "", 10);
      if (Number.isInteger(parsed) && parsed >= 0) options.failureSamples = parsed;
      index += 1;
    }
  }
  return options;
}

function tokensOf(text) {
  return text
    .toLowerCase()
    .split(/[^a-z0-9]+/u)
    .filter((token) => token.length > 0);
}

function embedText(text, dimension) {
  const vector = new Array(dimension).fill(0);
  for (const token of tokensOf(text)) {
    const digest = createHash("sha256").update(token).digest();
    const bucket = digest[0] % dimension;
    const sign = (digest[1] & 1) === 0 ? 1 : -1;
    vector[bucket] += sign;
  }
  let normSquared = 0;
  for (const value of vector) normSquared += value * value;
  if (normSquared === 0) {
    vector[0] = 1;
    return vector;
  }
  const norm = Math.sqrt(normSquared);
  return vector.map((value) => value / norm);
}

function cosineSimilarity(left, right) {
  const length = Math.min(left.length, right.length);
  let dot = 0;
  let leftNorm = 0;
  let rightNorm = 0;
  for (let index = 0; index < left.length; index += 1) {
    leftNorm += (left[index] ?? 0) ** 2;
  }
  for (let index = 0; index < right.length; index += 1) {
    rightNorm += (right[index] ?? 0) ** 2;
  }
  for (let index = 0; index < length; index += 1) {
    dot += (left[index] ?? 0) * (right[index] ?? 0);
  }
  if (leftNorm === 0 || rightNorm === 0) return 0;
  return dot / (Math.sqrt(leftNorm) * Math.sqrt(rightNorm));
}

async function startEmbeddingServer(dimension) {
  const stats = { requests: 0, texts: 0 };
  const server = createServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    let body = {};
    try {
      body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    } catch {
      // Invalid JSON gets a 400 below.
    }
    if (request.method !== "POST" || request.url !== "/v1/embeddings") {
      response.statusCode = 404;
      response.end(JSON.stringify({ error: "not found" }));
      return;
    }
    const rawInput = body.input;
    const inputs =
      typeof rawInput === "string"
        ? [rawInput]
        : Array.isArray(rawInput) && rawInput.every((item) => typeof item === "string")
          ? rawInput
          : null;
    if (inputs === null) {
      response.statusCode = 400;
      response.end(JSON.stringify({ error: "input must be a string or string array" }));
      return;
    }
    stats.requests += 1;
    stats.texts += inputs.length;
    const payload = {
      object: "list",
      model: typeof body.model === "string" ? body.model : "local",
      data: inputs.map((text, index) => ({
        object: "embedding",
        index,
        embedding: embedText(text, dimension),
      })),
    };
    const encoded = JSON.stringify(payload);
    response.statusCode = 200;
    response.setHeader("Content-Type", "application/json");
    response.setHeader("Content-Length", Buffer.byteLength(encoded));
    response.end(encoded);
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const address = server.address();
  return {
    url: `http://127.0.0.1:${address.port}`,
    stats,
    close: async () => {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(() => resolve()));
    },
  };
}

function matchesFilters(payload, filters) {
  if (!filters) return true;
  if (filters.documentIds !== undefined && !filters.documentIds.includes(payload.documentId)) {
    return false;
  }
  if (filters.chunkTypes !== undefined && !filters.chunkTypes.includes(payload.chunkType)) {
    return false;
  }
  if (filters.excludeChunkTypes?.includes(payload.chunkType)) return false;
  if (filters.pages !== undefined && !filters.pages.some((page) => payload.pages.includes(page))) {
    return false;
  }
  return true;
}

class LocalVectorStore {
  constructor() {
    this.name = "local-memory";
    this.collection = "local_chunks";
    this.points = new Map();
    this.searchCalls = 0;
    this.records = [];
  }

  async ensureCollection(spec) {
    this.collection = spec.name;
  }

  async upsert(records) {
    for (const record of records) {
      const key = `${record.documentId}:${record.chunkId}:${record.vectorHash}`;
      this.points.set(key, {
        documentId: record.documentId,
        chunkId: record.chunkId,
        vectorHash: record.vectorHash,
        vector: [...record.vector],
        payload: { ...record.payload },
      });
      this.records.push({ payload: { ...record.payload } });
    }
  }

  async search(query) {
    this.searchCalls += 1;
    const topK = Math.trunc(query.topK);
    if (!Number.isFinite(topK) || topK <= 0) return [];
    const results = [];
    for (const point of this.points.values()) {
      if (!matchesFilters(point.payload, query.filters)) continue;
      results.push({
        chunkId: point.chunkId,
        vectorHash: point.vectorHash,
        score: cosineSimilarity(query.vector, point.vector),
      });
    }
    results.sort((left, right) => {
      if (right.score !== left.score) return right.score - left.score;
      if (left.chunkId < right.chunkId) return -1;
      if (left.chunkId > right.chunkId) return 1;
      return 0;
    });
    return results.slice(0, topK);
  }

  async delete(refs) {
    for (const ref of refs) {
      this.points.delete(`${ref.documentId}:${ref.chunkId}:${ref.vectorHash}`);
    }
  }

  async count() {
    return this.points.size;
  }

  async close() {}
}

async function startRerankServer() {
  const stats = { requests: 0, texts: 0, textChars: 0 };
  let mode = "ok";
  const server = createServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    let body = {};
    try {
      body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    } catch {
      // Invalid JSON gets a 400 below.
    }
    stats.requests += 1;
    if (request.method !== "POST" || request.url !== "/rerank") {
      response.statusCode = 404;
      response.end(JSON.stringify({ error: "not found" }));
      return;
    }
    if (mode === "error") {
      const encoded = JSON.stringify({ error: "simulated upstream failure" });
      response.statusCode = 503;
      response.setHeader("Content-Type", "application/json");
      response.end(encoded);
      return;
    }
    const query = typeof body.query === "string" ? body.query : "";
    const texts = Array.isArray(body.texts)
      ? body.texts.filter((item) => typeof item === "string")
      : [];
    stats.texts += texts.length;
    stats.textChars += texts.reduce((sum, text) => sum + text.length, 0);
    const queryTokens = new Set(tokensOf(query));
    const payload = texts.map((text, index) => {
      const textTokens = new Set(tokensOf(text));
      let overlap = 0;
      for (const token of queryTokens) {
        if (textTokens.has(token)) overlap += 1;
      }
      const score = overlap + Math.min(text.length, 1000) / 100_000;
      return { index, score };
    });
    const encoded = JSON.stringify(payload);
    response.statusCode = 200;
    response.setHeader("Content-Type", "application/json");
    response.setHeader("Content-Length", Buffer.byteLength(encoded));
    response.end(encoded);
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const address = server.address();
  return {
    url: `http://127.0.0.1:${address.port}`,
    stats,
    setMode: (next) => {
      mode = next;
    },
    close: async () => {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(() => resolve()));
    },
  };
}

function suffixOf(documentId) {
  return documentId.replace(/^doc-/, "").slice(0, 8);
}

function makeIds(documentId, pageIndex, orderIndex) {
  const suffix = suffixOf(documentId);
  return {
    block: (page, order) =>
      `b-${suffix}-${String(page).padStart(4, "0")}-${String(order).padStart(4, "0")}`,
    table: `t-${suffix}-${String(pageIndex).padStart(4, "0")}-${String(orderIndex).padStart(4, "0")}`,
    cell: (tableId, row, col) =>
      `${tableId}-r${String(row).padStart(4, "0")}c${String(col).padStart(4, "0")}`,
    figure: (page, order) =>
      `fig-${suffix}-${String(page).padStart(4, "0")}-${String(order).padStart(4, "0")}`,
  };
}

function makeBlock(documentId, pageIndex, orderIndex, type, text, sectionPath, metadata = {}) {
  const ids = makeIds(documentId, pageIndex, orderIndex);
  return {
    id: ids.block(pageIndex, orderIndex),
    documentId,
    pageIndex,
    orderIndex,
    type,
    text,
    sectionPath,
    bbox: null,
    level: null,
    metadata,
  };
}

function makeTableCell(tableId, documentId, rowIndex, colIndex, text, options) {
  const ids = makeIds(documentId, 1, 0);
  return {
    id: ids.cell(tableId, rowIndex, colIndex),
    tableId,
    documentId,
    rowIndex,
    colIndex,
    rowSpan: 1,
    colSpan: 1,
    text,
    isHeader: options.isHeader,
    rowHeaderPath: options.rowHeaderPath ?? [],
    colHeaderPath: options.colHeaderPath ?? [],
    normalizedText: "",
    numberValue: null,
    unit: "",
    scale: 1,
  };
}

function makeFixture(filename, source, fixtureState) {
  const documentId = source.documentId;
  if (filename === "financial-report.pdf") {
    const ids = makeIds(documentId, 1, 0);
    const tableId = ids.table;
    const tableBlock = makeBlock(
      documentId,
      1,
      2,
      "table",
      "Metric | Values\nRevenue | 100\nMargin | 25",
      ["Overview"],
    );
    const boundImage = makeBlock(documentId, 1, 1, "image", "Revenue chart", ["Overview"], {
      figureId: ids.figure(1, 1),
      image_asset: "revenue-chart.png",
    });
    const fallbackImage = makeBlock(documentId, 2, 0, "image", "Standalone diagram", ["Figures"], {
      figureId: ids.figure(2, 0),
      image_asset: "standalone.png",
    });
    fixtureState.tableIds.add(tableId);
    fixtureState.boundFigureIds.add(ids.figure(1, 1));
    fixtureState.fallbackFigureIds.add(ids.figure(2, 0));
    const cells = [
      makeTableCell(tableId, documentId, 0, 0, "Metric", { isHeader: true }),
      makeTableCell(tableId, documentId, 0, 1, "Values", {
        isHeader: true,
        rowHeaderPath: ["Metric"],
      }),
      makeTableCell(tableId, documentId, 1, 0, "Revenue", {
        isHeader: true,
        colHeaderPath: ["Metric"],
      }),
      makeTableCell(tableId, documentId, 1, 1, "100", {
        isHeader: false,
        rowHeaderPath: ["Revenue"],
        colHeaderPath: ["Values"],
      }),
      makeTableCell(tableId, documentId, 2, 0, "Margin", {
        isHeader: true,
        colHeaderPath: ["Metric"],
      }),
      makeTableCell(tableId, documentId, 2, 1, "25", {
        isHeader: false,
        rowHeaderPath: ["Margin"],
        colHeaderPath: ["Values"],
      }),
    ];
    return {
      title: "Financial Report",
      pages: [
        { documentId, pageIndex: 1, width: 612, height: 792 },
        { documentId, pageIndex: 2, width: 612, height: 792 },
      ],
      blocks: [
        makeBlock(
          documentId,
          1,
          0,
          "text",
          "Revenue increased across all regions. Operating margin improved.",
          ["Overview"],
        ),
        boundImage,
        tableBlock,
        fallbackImage,
      ],
      tables: [
        {
          id: tableId,
          blockId: tableBlock.id,
          documentId,
          pageIndex: 1,
          bbox: null,
          caption: "Financial summary",
          footnotes: ["All figures in USD."],
          nRows: 3,
          nCols: 2,
          headerRows: 1,
          headerCols: 1,
          html: "<table></table>",
          markdown: "",
          unit: "",
          scale: 1,
        },
      ],
      cells,
      imageAssets: [
        {
          blockId: boundImage.id,
          name: "revenue-chart.png",
          mimeType: "image/png",
          data: new Uint8Array([1, 2, 3]),
        },
        {
          blockId: fallbackImage.id,
          name: "standalone.png",
          mimeType: "image/png",
          data: new Uint8Array([4, 5, 6]),
        },
      ],
      parserVersion: "local-fixture-1",
      parserFingerprint: "local-fixture-fp",
      normalizerVersion: "2",
    };
  }
  return {
    title: "Operations Guide",
    pages: [{ documentId, pageIndex: 1, width: null, height: null }],
    blocks: [
      makeBlock(documentId, 1, 0, "text", "Returns and refunds are processed within 30 days.", [
        "Operations",
      ]),
    ],
    tables: [],
    cells: [],
    imageAssets: [],
    parserVersion: "local-fixture-1",
    parserFingerprint: "local-fixture-fp",
    normalizerVersion: "2",
  };
}

function percentile(values, fraction) {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((left, right) => left - right);
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil(fraction * sorted.length) - 1));
  return sorted[index] ?? 0;
}

function roundMs(value) {
  return Math.round(value * 1000) / 1000;
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  const tempDir = mkdtempSync(path.join(os.tmpdir(), "ayaka-rag-local-run-"));
  const docsDir = path.join(tempDir, "docs");
  mkdirSync(docsDir, { recursive: true });
  const docPaths = [];
  const docs = [
    ["financial-report.pdf", "financial report bytes"],
    ["operations-guide.pdf", "operations guide bytes"],
  ];
  for (const [filename, content] of docs) {
    const fullPath = path.join(docsDir, filename);
    writeFileSync(fullPath, content);
    docPaths.push(fullPath);
  }

  const dimension = 32;
  const embeddingServer = await startEmbeddingServer(dimension);
  const rerankServer = await startRerankServer();
  const vectorStore = new LocalVectorStore();
  const fixtureState = {
    tableIds: new Set(),
    boundFigureIds: new Set(),
    fallbackFigureIds: new Set(),
  };
  const parser = {
    name: "local-fixture-parser",
    supports: () => true,
    fingerprint: async (source) =>
      createHash("sha256").update(source.sourceHash).digest("hex").slice(0, 16),
    parse: async (source) => makeFixture(source.filename, source, fixtureState),
    close: async () => {},
  };

  let rag = null;
  try {
    rag = await Rag.open(
      {
        dataDir: path.join(tempDir, "kb"),
        embedding: {
          endpoint: `${embeddingServer.url}/v1/embeddings`,
          model: "local-embed",
          timeoutMs: 5_000,
        },
        rerank: {
          endpoint: `${rerankServer.url}/rerank`,
          timeoutMs: 2_000,
          maxCandidates: 30,
          maxTextChars: 4_000,
        },
        retrieval: { topK: 5, maxContextChars: 14_000 },
      },
      { parser, vectorStore },
    );
    const handle = await rag.submitDocuments(docPaths);
    const report = await handle.wait();
    if (report.failed > 0 || report.ingested !== docPaths.length) {
      throw new Error(`fixture ingestion failed: ${JSON.stringify(report)}`);
    }
    const ingestEmbed = { ...embeddingServer.stats };

    const chunkCounts = {};
    for (const record of vectorStore.records) {
      const type = record.payload.chunkType ?? "unknown";
      chunkCounts[type] = (chunkCounts[type] ?? 0) + 1;
    }

    const tableId = [...fixtureState.tableIds][0];
    const boundFigureId = [...fixtureState.boundFigureIds][0];
    const fallbackFigureId = [...fixtureState.fallbackFigureIds][0];
    const qualityQueries = [
      {
        query: "Revenue 100",
        matches: (result) =>
          result.hits.some(
            (hit) =>
              hit.citation.locator.tableId === tableId &&
              hit.content.toLowerCase().includes("revenue"),
          ),
      },
      {
        query: "Revenue chart",
        matches: (result) =>
          result.hits.some(
            (hit) => hit.citation.media?.some((media) => media.figureId === boundFigureId) === true,
          ),
      },
      {
        query: "Standalone diagram",
        matches: (result) =>
          result.hits.some(
            (hit) =>
              hit.chunkType === "image" &&
              hit.citation.media?.some((media) => media.figureId === fallbackFigureId) === true,
          ),
      },
      {
        query: "refund",
        matches: (result) =>
          result.hits.some((hit) => hit.content.toLowerCase().includes("refund")),
      },
    ];

    // Warmup queries are excluded from latency and call counts.
    for (let index = 0; index < 2; index += 1) {
      await rag.search(qualityQueries[index % qualityQueries.length].query, { topK: 5 });
    }

    const embedRequestsBefore = embeddingServer.stats.requests;
    const embedTextsBefore = embeddingServer.stats.texts;
    const rerankRequestsBefore = rerankServer.stats.requests;
    const rerankTextsBefore = rerankServer.stats.texts;
    const rerankCharsBefore = rerankServer.stats.textChars;

    const latencies = [];
    const qualityResults = [];
    for (const caseItem of qualityQueries) {
      let matched = false;
      for (let sample = 0; sample < options.samples; sample += 1) {
        const startedAt = performance.now();
        const result = await rag.search(caseItem.query, { topK: 5 });
        latencies.push(performance.now() - startedAt);
        matched = caseItem.matches(result);
      }
      qualityResults.push({ query: caseItem.query, matched });
    }

    const measurementEmbed = {
      requests: embeddingServer.stats.requests - embedRequestsBefore,
      texts: embeddingServer.stats.texts - embedTextsBefore,
    };
    const measurementRerank = {
      requests: rerankServer.stats.requests - rerankRequestsBefore,
      texts: rerankServer.stats.texts - rerankTextsBefore,
      textChars: rerankServer.stats.textChars - rerankCharsBefore,
    };

    const failure = {
      queries: options.failureSamples,
      errors: 0,
      errorCodes: {},
      attempts: 0,
      retries: 0,
      requests: 0,
      errorRate: 0,
    };
    if (options.failureSamples > 0) {
      rerankServer.setMode("error");
      const requestsBeforeFailures = rerankServer.stats.requests;
      for (let index = 0; index < options.failureSamples; index += 1) {
        let traceRetries = 0;
        let traceCode = null;
        try {
          await rag.search(qualityQueries[index % qualityQueries.length].query, {
            topK: 5,
            onTrace: (event) => {
              if (event.stage === "rerank" && event.status === "error") {
                traceCode = event.code ?? null;
                traceRetries = event.retries ?? 0;
              }
            },
          });
        } catch (error) {
          if (error instanceof RerankError) {
            failure.errors += 1;
            const code = error.code;
            failure.errorCodes[code] = (failure.errorCodes[code] ?? 0) + 1;
            failure.attempts += error.attempts ?? 0;
            failure.retries +=
              traceRetries > 0 ? traceRetries : Math.max(0, (error.attempts ?? 1) - 1);
          } else {
            const code = traceCode ?? "unexpected_error";
            failure.errorCodes[code] = (failure.errorCodes[code] ?? 0) + 1;
          }
        }
      }
      failure.requests = rerankServer.stats.requests - requestsBeforeFailures;
      failure.errorRate = failure.queries === 0 ? 0 : failure.errors / failure.queries;
      rerankServer.setMode("ok");
    }

    const matchedCount = qualityResults.filter((item) => item.matched).length;
    const result = {
      generatedAt: new Date().toISOString(),
      runtime: {
        node: process.version,
        platform: process.platform,
        arch: process.arch,
      },
      fixture: {
        documents: report.ingested,
        chunks: { total: vectorStore.records.length, byType: chunkCounts },
        ingest: { embedRequests: ingestEmbed.requests, embedTexts: ingestEmbed.texts },
      },
      quality: {
        queries: qualityResults.length,
        matched: matchedCount,
        hitRate: qualityResults.length === 0 ? 0 : matchedCount / qualityResults.length,
        results: qualityResults,
      },
      latencyMs: {
        samples: latencies.length,
        p50: roundMs(percentile(latencies, 0.5)),
        p95: roundMs(percentile(latencies, 0.95)),
        min: roundMs(latencies.length === 0 ? 0 : Math.min(...latencies)),
        max: roundMs(latencies.length === 0 ? 0 : Math.max(...latencies)),
        warmupQueries: 2,
      },
      calls: {
        embedRequests: measurementEmbed.requests,
        embedTexts: measurementEmbed.texts,
        rerankRequests: measurementRerank.requests,
        rerankTexts: measurementRerank.texts,
        rerankTextChars: measurementRerank.textChars,
      },
      rerankFailures: failure,
      vectorSearchCalls: vectorStore.searchCalls,
      notes: [
        "Local in-memory fixture micro-measurement; single-machine, warmup 2 queries, no external services.",
        "Not a statistical benchmark or an external dataset conclusion.",
      ],
    };
    const json = `${JSON.stringify(result, null, 2)}\n`;
    process.stdout.write(json);
    if (options.out !== null) {
      writeFileSync(options.out, json);
    }
  } finally {
    if (rag !== null) {
      try {
        await rag.close();
      } catch {
        // Preserve the original failure.
      }
    }
    await embeddingServer.close();
    await rerankServer.close();
    rmSync(tempDir, { recursive: true, force: true });
  }
}

await main();
