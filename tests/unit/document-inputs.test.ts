import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { openRagInternal, Rag } from "../../src/client.js";
import type { RagConfig, ResolvedQueueConfig } from "../../src/config/index.js";
import { InvalidArgumentError, ParserError, VectorStoreError } from "../../src/errors.js";
import { validateSubmitInputs } from "../../src/ingestion/inputs.js";
import type { ParseResult, ParserSource } from "../../src/ingestion/parsers/types.js";
import { validateUserMetadata } from "../../src/metadata.js";
import { makeBlockId, NORMALIZER_VERSION, sha256Hex, type UserMetadata } from "../../src/models.js";
import { openDatabase } from "../../src/storage/sqlite.js";
import { FakeEmbeddingServer } from "../fakes/fake-embedding-server.js";
import { FakeParser } from "../fakes/fake-parser.js";
import { FakeVectorStore } from "../fakes/fake-vector-store.js";
import { FAST_QUEUE_OVERRIDES } from "../helpers/queue-timing.js";

function makeResult(source: ParserSource, text: string): ParseResult {
  return {
    title: `Doc ${source.filename}`,
    pages: [{ documentId: source.documentId, pageIndex: 1, width: null, height: null }],
    blocks: [
      {
        id: makeBlockId(source.documentId, 1, 0),
        documentId: source.documentId,
        pageIndex: 1,
        orderIndex: 0,
        type: "text",
        text,
        sectionPath: ["Body"],
        bbox: null,
        level: null,
        metadata: {},
      },
    ],
    tables: [],
    cells: [],
    imageAssets: [],
    parserVersion: "fake-parser-1",
    parserFingerprint: "fake-parser-fingerprint",
    normalizerVersion: NORMALIZER_VERSION,
  };
}

function defaultParserResult(source: ParserSource): ParseResult {
  const content = Buffer.from(source.bytes).toString("utf8");
  return makeResult(source, `Searchable ${source.filename} ${content}`);
}

function stagedFiles(dataDir: string): string[] {
  const root = path.join(dataDir, "cache", "submissions");
  if (!existsSync(root)) return [];
  const files: string[] = [];
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const fullPath = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(fullPath);
      else files.push(fullPath);
    }
  };
  walk(root);
  return files;
}

function bytes(text: string): Uint8Array {
  return new TextEncoder().encode(text);
}

class FailOnceVectorStore extends FakeVectorStore {
  private attempts = 0;
  override async upsert(records: Parameters<FakeVectorStore["upsert"]>[0]): Promise<void> {
    this.attempts += 1;
    if (this.attempts === 1) {
      throw new VectorStoreError("temporary vector failure", {
        code: "unavailable",
        retryable: true,
      });
    }
    await super.upsert(records);
  }
}

class FailSecondUpsertVectorStore extends FakeVectorStore {
  private attempts = 0;
  override async upsert(records: Parameters<FakeVectorStore["upsert"]>[0]): Promise<void> {
    this.attempts += 1;
    if (this.attempts === 2) {
      throw new VectorStoreError("temporary second-document failure", {
        code: "unavailable",
        retryable: true,
      });
    }
    await super.upsert(records);
  }
}

describe("metadata validation", () => {
  it("accepts flat string/number/boolean metadata and returns a defensive copy", () => {
    const input: UserMetadata = {
      tenant: "acme",
      "org_unit.v2-level": 7,
      score: -1.5,
      published: true,
      ["a".repeat(64)]: "b".repeat(1000),
    };
    const validated = validateUserMetadata(input);
    expect(validated).toEqual(input);
    expect(validated).not.toBe(input);
    expect(validateUserMetadata({}, { allowEmpty: true })).toEqual({});
  });

  it("rejects invalid metadata shapes, keys, counts, and values", () => {
    const invalidShapes: unknown[] = [
      null,
      undefined,
      "text",
      42,
      true,
      [],
      new Date(),
      new Uint8Array([1]),
    ];
    for (const value of invalidShapes) {
      expect(() => validateUserMetadata(value)).toThrow(InvalidArgumentError);
    }
    expect(() => validateUserMetadata({}, { allowEmpty: false })).toThrow(InvalidArgumentError);

    const nested: unknown = JSON.parse('{"__proto__":"x"}');
    const tooMany = Object.fromEntries(
      Array.from({ length: 33 }, (_, index) => [`key${index}`, index]),
    );
    const invalidObjects: unknown[] = [
      nested,
      { constructor: "x" },
      { prototype: "x" },
      { "": "x" },
      { "bad key": "x" },
      { "a/b": "x" },
      { 中文: "x" },
      { ["k".repeat(65)]: "x" },
      tooMany,
      { nested: { a: 1 } },
      { list: [1, 2] },
      { nothing: null },
      { missing: undefined },
      { nan: Number.NaN },
      { inf: Number.POSITIVE_INFINITY },
      { negInf: Number.NEGATIVE_INFINITY },
      { big: 1n },
      { long: "x".repeat(1001) },
    ];
    for (const value of invalidObjects) {
      expect(() => validateUserMetadata(value)).toThrow(InvalidArgumentError);
    }
  });
});

describe("submit input validation", () => {
  it("parses mixed path and data inputs and allows empty arrays", () => {
    const data = bytes("abc");
    expect(validateSubmitInputs([])).toEqual([]);
    expect(
      validateSubmitInputs([
        "relative/file.pdf",
        { path: "other/file.pdf", metadata: { tenant: "t1" } },
        { data, filename: "in-memory.pdf", mimeType: "application/pdf", metadata: { x: 1 } },
        { data, filename: "plain.bin", metadata: {} },
      ]),
    ).toEqual([
      { kind: "path", path: path.resolve("relative/file.pdf"), metadata: {} },
      {
        kind: "path",
        path: path.resolve("other/file.pdf"),
        metadata: { tenant: "t1" },
      },
      {
        kind: "data",
        data,
        filename: "in-memory.pdf",
        mimeType: "application/pdf",
        metadata: { x: 1 },
      },
      {
        kind: "data",
        data,
        filename: "plain.bin",
        metadata: {},
      },
    ]);
  });

  it("rejects malformed submit inputs", () => {
    const data = bytes("abc");
    const invalid: unknown[] = [
      "",
      "   ",
      null,
      42,
      { path: "" },
      { path: 42 },
      { path: "a.pdf", data, filename: "a.pdf" },
      { path: "a.pdf", filename: "override.pdf" },
      { data, filename: "" },
      { data, filename: "   " },
      { data, filename: ".." },
      { data, filename: "nested/a.pdf" },
      { data: "abc", filename: "a.pdf" },
      { data: new ArrayBuffer(3), filename: "a.pdf" },
      { data, filename: "a.pdf", mimeType: "" },
      { data, filename: "a.pdf", extra: 1 },
      { data, filename: "a.pdf", metadata: { nested: { a: 1 } } },
    ];
    for (const item of invalid) {
      expect(() => validateSubmitInputs(item)).toThrow(InvalidArgumentError);
    }
  });
});

describe("document inputs end to end", () => {
  let tempDir: string;
  let dataDir: string;
  let server: FakeEmbeddingServer;
  let serverUrl: string;
  let parser: FakeParser;
  let vectorStore: FakeVectorStore;
  let rag: Rag | null = null;

  function baseConfig(overrides: Partial<RagConfig> = {}): RagConfig {
    return {
      dataDir,
      embedding: { endpoint: `${serverUrl}/v1/embeddings`, model: "fake-model" },
      ...overrides,
    };
  }

  async function openRag(
    options: {
      deps?: { parser: FakeParser; vectorStore: FakeVectorStore };
      queueOverrides?: Partial<ResolvedQueueConfig>;
    } = {},
  ): Promise<Rag> {
    const deps = options.deps ?? { parser, vectorStore };
    if (options.queueOverrides === undefined) {
      const instance = await Rag.open(baseConfig(), deps);
      rag = instance;
      return instance;
    }
    const instance = await openRagInternal(baseConfig(), deps, options.queueOverrides);
    rag = instance;
    return instance;
  }

  beforeEach(async () => {
    tempDir = mkdtempSync(path.join(os.tmpdir(), "ayaka-document-inputs-"));
    dataDir = path.join(tempDir, "kb");
    server = new FakeEmbeddingServer({ dimension: 8 });
    serverUrl = (await server.start()).url;
    parser = new FakeParser();
    parser.result = defaultParserResult;
    vectorStore = new FakeVectorStore();
    rag = null;
  });

  afterEach(async () => {
    if (rag !== null) {
      try {
        await rag.close();
      } catch {
        // Preserve the test failure that left the instance open.
      }
      rag = null;
    }
    await server.close();
    rmSync(tempDir, { recursive: true, force: true });
  });

  it("ingests bytes inputs with metadata, inferred MIME, logical memory source, and staging cleanup", async () => {
    const instance = await openRag();
    const content = bytes("alpha apples from memory");
    const metadata: UserMetadata = { tenant: "acme", public: true, tier: 2 };
    const handle = await instance.submitDocuments({
      data: content,
      filename: "bytes-report.pdf",
      metadata,
    });
    const report = await handle.wait({ timeoutMs: 5000 });
    expect(report).toMatchObject({ total: 1, ingested: 1, skipped: 0, failed: 0 });
    const item = report.items[0];
    expect(item).toMatchObject({
      path: "memory:bytes-report.pdf",
      status: "ingested",
      filename: "bytes-report.pdf",
      sourceHash: sha256Hex(content),
    });

    const parseCall = parser.parseCalls[0];
    expect(parseCall?.source).toMatchObject({
      path: "memory:bytes-report.pdf",
      filename: "bytes-report.pdf",
      mimeType: "application/pdf",
    });
    expect(parseCall?.source.bytes).toEqual(content);
    expect(stagedFiles(dataDir)).toEqual([]);

    const documentId = item?.documentId;
    if (documentId === undefined) throw new Error("expected documentId");
    const document = await instance.getDocument(documentId);
    expect(document).toMatchObject({
      id: documentId,
      version: 1,
      sourcePath: "memory:bytes-report.pdf",
      filename: "bytes-report.pdf",
      sourceHash: sha256Hex(content),
      metadata: {},
      userMetadata: metadata,
    });
    const artifactPath = path.join(dataDir, "artifacts", "sources", documentId, "bytes-report.pdf");
    expect(new Uint8Array(readFileSync(artifactPath))).toEqual(content);

    const filtered = await instance.search("alpha", {
      filters: { metadata: { tenant: "acme", public: true } },
    });
    expect(filtered.hits.map((hit) => hit.citation.documentId)).toContain(documentId);
    expect(filtered.hits[0]?.citation.source.uri).toBe("memory:bytes-report.pdf");
    expect(filtered.hits[0]?.citation.source.uri).not.toContain("cache/submissions");
    const unmatched = await instance.search("alpha", {
      filters: { metadata: { tenant: "missing" } },
    });
    expect(unmatched.hits).toEqual([]);
    expect(unmatched.context).toEqual([]);
  });

  it("applies path object metadata to files and inherits directory metadata to expanded files", async () => {
    const instance = await openRag();
    const docsDir = path.join(tempDir, "docs");
    mkdirSync(path.join(docsDir, "nested"), { recursive: true });
    const fileA = path.join(docsDir, "a.pdf");
    const fileB = path.join(docsDir, "nested", "b.pdf");
    writeFileSync(fileA, "alpha apples file a");
    writeFileSync(fileB, "beta bananas file b");

    const fileHandle = await instance.submitDocuments({
      path: fileA,
      metadata: { tenant: "file-tenant", public: true },
    });
    const fileReport = await fileHandle.wait({ timeoutMs: 5000 });
    expect(fileReport).toMatchObject({ total: 1, ingested: 1, skipped: 0, failed: 0 });
    const firstId = fileReport.items[0]?.documentId;
    if (firstId === undefined) throw new Error("expected documentId");
    expect(await instance.getDocument(firstId)).toMatchObject({
      sourcePath: fileA,
      filename: "a.pdf",
      userMetadata: { tenant: "file-tenant", public: true },
    });
    expect(parser.parseCalls[0]?.source.path).toBe(fileA);

    const dirHandle = await instance.submitDocuments({
      path: docsDir,
      metadata: { tenant: "dir-tenant", department: "legal" },
    });
    const dirReport = await dirHandle.wait({ timeoutMs: 5000 });
    expect(dirReport).toMatchObject({ total: 2, ingested: 2, skipped: 0, failed: 0 });
    expect(dirReport.items.map((item) => item.path)).toEqual([fileA, fileB]);

    const documents = await instance.listDocuments();
    expect(documents).toHaveLength(2);
    for (const document of documents) {
      expect(document.userMetadata).toEqual({ tenant: "dir-tenant", department: "legal" });
      expect(document.version).toBe(1);
    }
    expect(await instance.getDocument(firstId)).toMatchObject({
      sourcePath: fileA,
      userMetadata: { tenant: "dir-tenant", department: "legal" },
      version: 1,
    });
    expect(parser.parseCalls).toHaveLength(3);

    const tenantA = await instance.search("alpha", {
      filters: { metadata: { tenant: "dir-tenant", department: "legal" } },
    });
    expect(tenantA.hits.map((hit) => hit.citation.documentId)).toContain(firstId);
    const tenantB = await instance.search("beta", {
      filters: { metadata: { tenant: "dir-tenant", department: "legal" } },
    });
    expect(tenantB.hits.map((hit) => hit.citation.source.filename)).toContain("b.pdf");
    const oldTenant = await instance.search("alpha", {
      filters: { metadata: { tenant: "file-tenant" } },
    });
    expect(oldTenant.hits).toEqual([]);
  });

  it("supports mixed path, path-object, and bytes inputs in one submission", async () => {
    const instance = await openRag();
    const docsDir = path.join(tempDir, "mixed");
    mkdirSync(docsDir, { recursive: true });
    const plainPath = path.join(docsDir, "plain.pdf");
    const metadataPath = path.join(docsDir, "tagged.pdf");
    writeFileSync(plainPath, "alpha apples plain");
    writeFileSync(metadataPath, "beta bananas tagged");

    const handle = await instance.submitDocuments([
      plainPath,
      { path: metadataPath, metadata: { tenant: "path-tenant" } },
      {
        data: bytes("gamma grapes in memory"),
        filename: "memory-file.bin",
        mimeType: "application/pdf",
        metadata: { tenant: "memory-tenant" },
      },
    ]);
    const report = await handle.wait({ timeoutMs: 5000 });
    expect(report).toMatchObject({ total: 3, ingested: 3, skipped: 0, failed: 0 });
    expect(report.items.map((item) => item.path)).toEqual([
      plainPath,
      metadataPath,
      "memory:memory-file.bin",
    ]);
    expect(stagedFiles(dataDir)).toEqual([]);

    const documents = await instance.listDocuments();
    const byPath = new Map(documents.map((document) => [document.sourcePath, document]));
    expect(byPath.get(plainPath)?.userMetadata).toEqual({});
    expect(byPath.get(metadataPath)?.userMetadata).toEqual({ tenant: "path-tenant" });
    expect(byPath.get("memory:memory-file.bin")?.userMetadata).toEqual({
      tenant: "memory-tenant",
    });
    expect(byPath.get("memory:memory-file.bin")?.filename).toBe("memory-file.bin");
    const memoryParse = parser.parseCalls.find(
      (call) => call.source.filename === "memory-file.bin",
    );
    expect(memoryParse?.source.mimeType).toBe("application/pdf");

    const pathTenant = await instance.search("beta", {
      filters: { metadata: { tenant: "path-tenant" } },
    });
    expect(pathTenant.hits[0]?.citation.source.uri).toBe(metadataPath);
    const memoryTenant = await instance.search("gamma", {
      filters: { metadata: { tenant: "memory-tenant" } },
    });
    expect(memoryTenant.hits[0]?.citation.source.uri).toBe("memory:memory-file.bin");
  });

  it("keeps source.uri equal to the resolved sourcePath for path inputs without leaking staging paths", async () => {
    const instance = await openRag();
    const filePath = path.join(tempDir, "docs", "relative-source.pdf");
    mkdirSync(path.dirname(filePath), { recursive: true });
    writeFileSync(filePath, "delta resolved path content");
    const relativePath = path.relative(process.cwd(), filePath);
    expect(path.isAbsolute(relativePath)).toBe(false);

    const handle = await instance.submitDocuments(relativePath);
    const report = await handle.wait({ timeoutMs: 5000 });
    expect(report.items[0]?.status).toBe("ingested");
    const documentId = report.items[0]?.documentId;
    if (documentId === undefined) throw new Error("expected document id");
    const document = await instance.getDocument(documentId);
    expect(document?.sourcePath).toBe(filePath);
    const result = await instance.search("delta resolved");
    expect(result.hits[0]?.citation.source.uri).toBe(filePath);
    expect(result.hits[0]?.citation.source.uri).not.toContain("cache/submissions");
  });

  it("updates metadata-only changes without bumping version and versions new content for the same filename", async () => {
    const instance = await openRag();
    const firstBytes = bytes("gamma grapes stable v1");
    const firstHandle = await instance.submitDocuments({
      data: firstBytes,
      filename: "stable.pdf",
      metadata: { tenant: "v1" },
    });
    const firstReport = await firstHandle.wait({ timeoutMs: 5000 });
    expect(firstReport).toMatchObject({ total: 1, ingested: 1, skipped: 0, failed: 0 });
    const documentId = firstReport.items[0]?.documentId;
    if (documentId === undefined) throw new Error("expected documentId");
    expect(parser.parseCalls).toHaveLength(1);
    expect(stagedFiles(dataDir)).toEqual([]);

    const metadataHandle = await instance.submitDocuments({
      data: firstBytes,
      filename: "stable.pdf",
      metadata: { tenant: "v2", public: false },
    });
    const metadataReport = await metadataHandle.wait({ timeoutMs: 5000 });
    expect(metadataReport).toMatchObject({ total: 1, ingested: 1, skipped: 0, failed: 0 });
    expect(metadataReport.items[0]?.documentId).toBe(documentId);
    expect(await instance.getDocument(documentId)).toMatchObject({
      id: documentId,
      version: 1,
      sourcePath: "memory:stable.pdf",
      userMetadata: { tenant: "v2", public: false },
    });
    expect(parser.parseCalls).toHaveLength(2);
    expect(stagedFiles(dataDir)).toEqual([]);
    expect(
      (
        await instance.search("gamma", {
          filters: { metadata: { tenant: "v1" } },
        })
      ).hits,
    ).toEqual([]);

    const skipHandle = await instance.submitDocuments({
      data: firstBytes,
      filename: "stable.pdf",
      metadata: { tenant: "v2", public: false },
    });
    const skipReport = await skipHandle.wait({ timeoutMs: 5000 });
    expect(skipReport).toMatchObject({ total: 1, ingested: 0, skipped: 1, failed: 0 });
    expect(skipReport.items[0]?.documentId).toBe(documentId);
    expect(parser.parseCalls).toHaveLength(2);
    expect(stagedFiles(dataDir)).toEqual([]);

    const oldArtifactDir = path.join(dataDir, "artifacts", "sources", documentId);
    const newBytes = bytes("delta dates stable v2");
    const replaceHandle = await instance.submitDocuments({
      data: newBytes,
      filename: "stable.pdf",
      metadata: { tenant: "v2", public: false },
    });
    const replaceReport = await replaceHandle.wait({ timeoutMs: 5000 });
    expect(replaceReport).toMatchObject({ total: 1, ingested: 1, skipped: 0, failed: 0 });
    const newId = replaceReport.items[0]?.documentId;
    if (newId === undefined) throw new Error("expected replacement documentId");
    expect(newId).not.toBe(documentId);
    expect(await instance.getDocument(documentId)).toBeNull();
    expect(await instance.getDocument(newId)).toMatchObject({
      id: newId,
      version: 2,
      sourcePath: "memory:stable.pdf",
      userMetadata: { tenant: "v2", public: false },
    });
    expect(existsSync(oldArtifactDir)).toBe(false);
    expect(stagedFiles(dataDir)).toEqual([]);

    const updatedSearch = await instance.search("delta", {
      filters: { metadata: { tenant: "v2", public: false } },
    });
    expect(updatedSearch.hits[0]?.citation.documentId).toBe(newId);
    expect(updatedSearch.hits[0]?.citation.source.version).toBe(2);
  });

  it("cleans staged bytes after a completed job with per-file parse failure", async () => {
    const failingParser = new FakeParser();
    failingParser.result = (source) => {
      if (source.filename === "fail.pdf") {
        throw new ParserError("bad parse", { code: "parse_failed", retryable: true });
      }
      return defaultParserResult(source);
    };
    const instance = await openRag({ deps: { parser: failingParser, vectorStore } });
    const failedHandle = await instance.submitDocuments({
      data: bytes("broken payload"),
      filename: "fail.pdf",
    });
    const failedReport = await failedHandle.wait({ timeoutMs: 5000 });
    expect(failedReport).toMatchObject({ total: 1, ingested: 0, skipped: 0, failed: 1 });
    expect(failedReport.items[0]).toMatchObject({
      path: "memory:fail.pdf",
      status: "failed",
      error: { stage: "parse", code: "parse_failed", retryable: true },
    });
    expect(await failedHandle.retry()).toBe("not_failed");
    expect(stagedFiles(dataDir)).toEqual([]);
  });

  it("cleans staged bytes after a completed job with an unsupported source", async () => {
    const selectiveParser = new FakeParser({
      supports: (source) => !source.filename.endsWith(".unsupported"),
    });
    const instance = await openRag({ deps: { parser: selectiveParser, vectorStore } });
    const handle = await instance.submitDocuments({
      data: bytes("unsupported payload"),
      filename: "bad.unsupported",
    });
    const report = await handle.wait({ timeoutMs: 5000 });
    expect(report).toMatchObject({ total: 1, ingested: 0, skipped: 0, failed: 1 });
    expect(report.items[0]?.path).toBe("memory:bad.unsupported");
    expect(stagedFiles(dataDir)).toEqual([]);
  });

  it("retries multi-entry bytes jobs after partial success without losing staging", async () => {
    const retryStore = new FailSecondUpsertVectorStore();
    const instance = await openRag({
      deps: { parser, vectorStore: retryStore },
      queueOverrides: { ...FAST_QUEUE_OVERRIDES, attempts: 2, backoffDelayMs: 10 },
    });
    const handle = await instance.submitDocuments([
      { data: bytes("first multi entry alpha"), filename: "first.pdf" },
      { data: bytes("second multi entry beta"), filename: "second.pdf" },
    ]);
    const report = await handle.wait({ timeoutMs: 5000 });
    expect(report).toMatchObject({ total: 2, ingested: 1, skipped: 1, failed: 0 });
    expect((await instance.listDocuments()).map((doc) => doc.sourcePath).sort()).toEqual([
      "memory:first.pdf",
      "memory:second.pdf",
    ]);
    expect(stagedFiles(dataDir)).toEqual([]);
  });

  it("keeps staged bytes across a retryable job failure and cleans them after retry success", async () => {
    const retryStore = new FailOnceVectorStore();
    const instance = await openRag({
      deps: { parser, vectorStore: retryStore },
      queueOverrides: { ...FAST_QUEUE_OVERRIDES, attempts: 2, backoffDelayMs: 10 },
    });
    const handle = await instance.submitDocuments({
      data: bytes("retryable payload"),
      filename: "retry.pdf",
    });
    const report = await handle.wait({ timeoutMs: 5000 });
    expect(report).toMatchObject({ total: 1, ingested: 1, skipped: 0, failed: 0 });
    expect(stagedFiles(dataDir)).toEqual([]);
  });

  it("fails fast on invalid inputs without staging files, parsing, or enqueueing jobs", async () => {
    const instance = await openRag();
    const filePath = path.join(tempDir, "docs", "valid.pdf");
    mkdirSync(path.dirname(filePath), { recursive: true });
    writeFileSync(filePath, "valid file");
    const data = bytes("bytes payload");
    const tooMany = Object.fromEntries(
      Array.from({ length: 33 }, (_, index) => [`key${index}`, index]),
    );
    const invalidInputs: unknown[] = [
      "",
      "   ",
      null,
      42,
      { path: filePath, data, filename: "both.pdf" },
      { path: filePath, filename: "override.pdf" },
      { path: filePath, metadata: { nested: { a: 1 } } },
      { path: filePath, metadata: { invalid: Number.NaN } },
      { path: filePath, metadata: { "bad key": 1 } },
      { path: filePath, metadata: JSON.parse('{"__proto__":"x"}') },
      { path: filePath, metadata: tooMany },
      { data: "not-bytes", filename: "bad.pdf" },
      { data: new ArrayBuffer(2), filename: "bad.pdf" },
      { data, filename: "" },
      { data, filename: "   " },
      { data, filename: ".." },
      { data, filename: "../evil.pdf" },
      { data, filename: "nested/evil.pdf" },
      { data, filename: "bad.pdf", mimeType: "" },
      { data, filename: "bad.pdf", metadata: { nested: [1] } },
      { data, filename: "bad.pdf", metadata: { long: "x".repeat(1001) } },
      { data, filename: "bad.pdf", metadata: { inf: Number.POSITIVE_INFINITY } },
      [
        { data, filename: "duplicate.pdf" },
        { data: bytes("other bytes"), filename: "duplicate.pdf" },
      ],
    ];
    for (const input of invalidInputs) {
      await expect(
        instance.submitDocuments(input as Parameters<Rag["submitDocuments"]>[0]),
      ).rejects.toBeInstanceOf(InvalidArgumentError);
    }
    expect(parser.parseCalls).toHaveLength(0);
    expect(stagedFiles(dataDir)).toEqual([]);
    const db = openDatabase(path.join(dataDir, "ayaka.sqlite3"));
    try {
      const count = db.prepare("SELECT COUNT(*) AS count FROM ingest_jobs").get() as {
        count: number;
      };
      expect(count.count).toBe(0);
    } finally {
      db.close();
    }

    const emptyMetadataHandle = await instance.submitDocuments({
      path: filePath,
      metadata: {},
    });
    const emptyMetadataReport = await emptyMetadataHandle.wait({ timeoutMs: 5000 });
    expect(emptyMetadataReport).toMatchObject({ total: 1, ingested: 1 });
    const id = emptyMetadataReport.items[0]?.documentId;
    if (id === undefined) throw new Error("expected documentId");
    expect((await instance.getDocument(id))?.userMetadata).toEqual({});
  });

  it("validates mimeType fallback from filename extension for bytes inputs", async () => {
    const instance = await openRag();
    const handle = await instance.submitDocuments([
      { data: bytes("unknown extension alpha"), filename: "data.unknownext" },
      { data: bytes("html content beta"), filename: "page.html", metadata: { kind: "web" } },
      { data: bytes("bitmap bytes gamma"), filename: "scan.bmp" },
    ]);
    const report = await handle.wait({ timeoutMs: 5000 });
    expect(report).toMatchObject({ total: 3, ingested: 3, skipped: 0, failed: 0 });
    const unknownParse = parser.parseCalls.find(
      (call) => call.source.filename === "data.unknownext",
    );
    expect(unknownParse?.source.mimeType).toBeUndefined();
    const htmlParse = parser.parseCalls.find((call) => call.source.filename === "page.html");
    expect(htmlParse?.source.mimeType).toBe("text/html");
    const bmpParse = parser.parseCalls.find((call) => call.source.filename === "scan.bmp");
    expect(bmpParse?.source.mimeType).toBe("image/bmp");
    expect(stagedFiles(dataDir)).toEqual([]);
  });
});
