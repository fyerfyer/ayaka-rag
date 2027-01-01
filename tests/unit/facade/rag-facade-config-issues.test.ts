import path from "node:path";
import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { NORMALIZER_VERSION } from "../../../src/domain/versions.js";
import { IndexNotReadyError } from "../../../src/errors.js";
import type { FakeEmbeddingServer } from "../../fakes/fake-embedding-server.js";
import type { FakeParser } from "../../fakes/fake-parser.js";
import { createRagFacadeHarness, expectError } from "./rag-facade-helpers.js";

const harness = createRagFacadeHarness();
const { openRag, baseConfig, submitAndWait, writeDoc } = harness;

let tempDir: string;
let server: FakeEmbeddingServer;
let serverUrl: string;
let parser: FakeParser;

describe("Rag facade", () => {
  beforeEach(async () => {
    const ctx = await harness.setup();
    tempDir = ctx.tempDir;
    server = ctx.server;
    serverUrl = ctx.serverUrl;
    parser = ctx.parser;
  });

  afterEach(async () => await harness.cleanup());

  it("applies document prefixes during ingestion and query prefixes during search", async () => {
    const docPath = writeDoc("prefixed.pdf", "prefixed-bytes");
    const instance = await openRag(
      baseConfig({
        embedding: {
          endpoint: `${serverUrl}/v1/embeddings`,
          model: "fake-model",
          queryPrefix: "query: ",
          documentPrefix: "passage: ",
        },
      }),
    );
    const report = await submitAndWait(instance, docPath);
    expect(report.ingested).toBe(1);
    expect(server.requests).toHaveLength(1);
    const ingestBody = server.requests[0]?.body as { input: string[] };
    expect(ingestBody.input).toHaveLength(1);
    expect(ingestBody.input[0]).toMatch(/^passage: /);
    expect(ingestBody.input[0]).toContain("Facade searchable apples content.");

    const result = await instance.search("apples");
    expect(result.hits.length).toBeGreaterThan(0);
    expect(server.requests).toHaveLength(2);
    const queryBody = server.requests[1]?.body as { input: string[] };
    expect(queryBody.input).toEqual(["query: apples"]);
    const topHit = result.hits[0];
    if (topHit === undefined) throw new Error("expected top hit");
    expect(topHit.chunkType).toBe("text");
    expect(topHit.scores.channels).toBeTypeOf("object");
    expect(topHit.scores.fused).toBeTypeOf("number");
    expect(topHit.citation.source).toMatchObject({
      uri: docPath,
      filename: "prefixed.pdf",
      contentHash: expect.any(String),
      parserVersion: "fake-parser-1",
      version: 1,
    });

    const documents = await instance.listDocuments();
    const document = documents[0];
    if (document === undefined) throw new Error("expected document");
    expect(document).not.toHaveProperty("parserFingerprint");
    expect(document).not.toHaveProperty("normalizerVersion");
    expect(document).not.toHaveProperty("metadata");
    expect(await instance.getDocument(document.id)).toEqual(document);
  });

  it("treats legacy manifests without embedding limit/prefix fields as defaults and flags changed config as stale", async () => {
    const docPath = writeDoc("legacy-manifest.pdf", "legacy-manifest-bytes");
    const first = await openRag(baseConfig());
    const report = await submitAndWait(first, docPath);
    expect(report.ingested).toBe(1);
    const ingestedStatus = await first.status();
    expect(ingestedStatus.configuration.embedding).toMatchObject({
      model: "fake-model",
      dimension: 8,
      normalize: true,
      maxInputChars: 12_000,
      queryPrefix: "",
      documentPrefix: "",
    });
    await first.close();
    harness.currentRag = null;

    const dbPath = path.join(tempDir, "kb", "ayaka.sqlite3");
    const raw = new Database(dbPath);
    try {
      const row = raw.prepare("SELECT manifest_json FROM index_manifest WHERE id = 1").get() as {
        manifest_json: string;
      };
      const manifest = JSON.parse(row.manifest_json) as {
        embedding: Record<string, unknown>;
      };
      delete manifest.embedding.maxInputChars;
      delete manifest.embedding.queryPrefix;
      delete manifest.embedding.documentPrefix;
      raw
        .prepare("UPDATE index_manifest SET manifest_json = ? WHERE id = 1")
        .run(JSON.stringify(manifest));
    } finally {
      raw.close();
    }

    const legacy = await openRag(baseConfig());
    const legacyStatus = await legacy.status();
    expect(legacyStatus.state).toBe("ready");
    expect(legacyStatus.issues).toEqual([]);
    const legacySearch = await legacy.search("apples");
    expect(legacySearch.hits.length).toBeGreaterThan(0);
    await legacy.close();
    harness.currentRag = null;

    const changedLimit = await openRag(
      baseConfig({
        embedding: {
          endpoint: `${serverUrl}/v1/embeddings`,
          model: "fake-model",
          maxInputChars: 500,
        },
      }),
    );
    const limitStatus = await changedLimit.status();
    expect(limitStatus.state).toBe("not_ready");
    expect(
      limitStatus.issues.some(
        (issue) => issue.code === "index_stale" && issue.message.includes("maxInputChars"),
      ),
    ).toBe(true);
    await expectError(changedLimit.search("apples"), IndexNotReadyError, "index_stale");
    await expectError(changedLimit.submitDocuments(docPath), IndexNotReadyError, "index_stale");
    await changedLimit.close();
    harness.currentRag = null;

    const changedPrefix = await openRag(
      baseConfig({
        embedding: {
          endpoint: `${serverUrl}/v1/embeddings`,
          model: "fake-model",
          queryPrefix: "query: ",
          documentPrefix: "passage: ",
        },
      }),
    );
    const prefixStatus = await changedPrefix.status();
    expect(prefixStatus.state).toBe("not_ready");
    expect(
      prefixStatus.issues.some(
        (issue) => issue.code === "index_stale" && issue.message.includes("queryPrefix"),
      ),
    ).toBe(true);
    expect(
      prefixStatus.issues.some(
        (issue) => issue.code === "index_stale" && issue.message.includes("documentPrefix"),
      ),
    ).toBe(true);
    await expectError(changedPrefix.search("apples"), IndexNotReadyError, "index_stale");
  });

  it("reports structured issue codes for manifest, chunk, lexical projection, and stale-compatibility failures", async () => {
    const docPath = writeDoc("issue-codes.pdf", "issue-codes-bytes");
    const instance = await openRag(baseConfig());
    await submitAndWait(instance, docPath);

    const db = new Database(path.join(tempDir, "kb", "ayaka.sqlite3"));
    try {
      db.prepare("DELETE FROM chunks_fts_word").run();
    } finally {
      db.close();
    }
    const projectionStatus = await instance.status();
    expect(projectionStatus.state).toBe("not_ready");
    expect(projectionStatus.issues).toEqual([
      {
        code: "projection_missing",
        message: expect.stringContaining("lexical projection is not ready"),
      },
    ]);

    const missingManifestDb = new Database(path.join(tempDir, "kb", "ayaka.sqlite3"));
    try {
      missingManifestDb.prepare("DELETE FROM index_manifest WHERE id = 1").run();
    } finally {
      missingManifestDb.close();
    }
    const manifestStatus = await instance.status();
    expect(manifestStatus.state).toBe("not_ready");
    expect(manifestStatus.issues).toEqual([
      {
        code: "manifest_missing",
        message: "index manifest is missing; ingest documents to rebuild the index",
      },
    ]);
  });

  it("reports no_chunks for a document with no indexable chunks", async () => {
    parser.result = (source) => ({
      title: "Empty Document",
      pages: [{ documentId: source.documentId, pageIndex: 1, width: null, height: null }],
      blocks: [],
      tables: [],
      cells: [],
      imageAssets: [],
      parserVersion: "fake-parser-1",
      parserFingerprint: "fake-parser-fingerprint",
      normalizerVersion: NORMALIZER_VERSION,
    });
    const instance = await openRag(baseConfig());
    const report = await submitAndWait(instance, writeDoc("empty.pdf", "empty-bytes"));
    expect(report.items[0]?.status).toBe("skipped");
    const status = await instance.status();
    expect(status.state).toBe("not_ready");
    expect(status.issues).toEqual([
      {
        code: "no_chunks",
        message: "index contains no chunks; ingest documents with text content",
      },
    ]);
  });

  it("reports index_stale and blocks search/submit/repair when chunking hash changes", async () => {
    const docPath = writeDoc("chunking-change.pdf", "chunking-change-bytes");
    const first = await openRag(baseConfig({ language: "en" }));
    const report = await submitAndWait(first, docPath);
    expect(report.ingested).toBe(1);
    await first.close();
    harness.currentRag = null;

    const changed = await openRag(baseConfig({ language: "zh" }));
    const status = await changed.status();
    expect(status.state).toBe("not_ready");
    expect(
      status.issues.some(
        (issue) => issue.code === "index_stale" && issue.message.includes("chunking hash"),
      ),
    ).toBe(true);
    await expectError(changed.search("apples"), IndexNotReadyError, "index_stale");
    await expectError(changed.submitDocuments(docPath), IndexNotReadyError, "index_stale");
    await expectError(changed.repairIndex(), IndexNotReadyError, "index_stale");
  });
});
