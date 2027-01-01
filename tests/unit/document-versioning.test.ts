import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { ImageAsset, ParseResult, ParserSource } from "../../src/adapters.js";
import { Rag } from "../../src/client.js";
import type { RagConfig, RagDependencies } from "../../src/contracts/config.js";
import { makeBlockId, sha256Hex } from "../../src/domain/ids.js";
import { NORMALIZER_VERSION } from "../../src/domain/versions.js";
import { FakeEmbeddingServer } from "../fakes/fake-embedding-server.js";
import { FakeParser } from "../fakes/fake-parser.js";
import { FakeVectorStore } from "../fakes/fake-vector-store.js";

function makeResult(
  source: ParserSource,
  text: string,
  options: { normalizerVersion?: string; imageAssets?: ImageAsset[] } = {},
): ParseResult {
  return {
    title: "Versioned Document",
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
    imageAssets: options.imageAssets ?? [],
    parserVersion: "fake-parser-1",
    parserFingerprint: "fake-parser-fingerprint",
    normalizerVersion: options.normalizerVersion ?? NORMALIZER_VERSION,
  };
}

describe("document versioning", () => {
  let tempDir: string;
  let dataDir: string;
  let server: FakeEmbeddingServer;
  let serverUrl: string;
  let parser: FakeParser;
  let vectorStore: FakeVectorStore;
  let currentRag: Rag | null = null;

  function baseConfig(overrides: Partial<RagConfig> = {}): RagConfig {
    return {
      dataDir,
      embedding: { endpoint: `${serverUrl}/v1/embeddings`, model: "fake-model" },
      ...overrides,
    };
  }

  async function openRag(
    options: { config?: Partial<RagConfig>; deps?: RagDependencies } = {},
  ): Promise<Rag> {
    const instance = await Rag.open(
      baseConfig(options.config),
      options.deps ?? { parser, vectorStore },
    );
    currentRag = instance;
    return instance;
  }

  function writeDoc(name: string, content: string): string {
    const docsDir = path.join(tempDir, "docs");
    mkdirSync(docsDir, { recursive: true });
    const filePath = path.join(docsDir, name);
    writeFileSync(filePath, content);
    return filePath;
  }

  async function submit(instance: Rag, paths: string | string[], opts?: { force?: boolean }) {
    const handle = await instance.submitDocuments(paths, opts);
    return await handle.wait();
  }

  beforeEach(async () => {
    tempDir = mkdtempSync(path.join(os.tmpdir(), "ayaka-rag-versioning-"));
    dataDir = path.join(tempDir, "kb");
    server = new FakeEmbeddingServer({ dimension: 8 });
    const started = await server.start();
    serverUrl = started.url;
    parser = new FakeParser();
    vectorStore = new FakeVectorStore();
    currentRag = null;
  });

  afterEach(async () => {
    if (currentRag !== null) {
      try {
        await currentRag.close();
      } catch {
        // Preserve the test failure that left the instance open.
      }
      currentRag = null;
    }
    await server.close();
    rmSync(tempDir, { recursive: true, force: true });
  });

  it("replaces the previous version on same-path content change and cleans old evidence, vectors, and artifacts", async () => {
    const file = writeDoc("report.pdf", "content-v1");
    let content = "apples first version content";
    parser.result = (source) =>
      makeResult(source, content, {
        imageAssets: [
          {
            blockId: makeBlockId(source.documentId, 1, 0),
            name: "figure.png",
            mimeType: "image/png",
            data: new Uint8Array([1, 2, 3]),
          },
        ],
      });
    const instance = await openRag();

    const first = await submit(instance, file);
    expect(first.ingested).toBe(1);
    const oldId = first.items[0]?.documentId;
    if (oldId === undefined) throw new Error("expected first document id");
    const oldDoc = await instance.getDocument(oldId);
    expect(oldDoc).toMatchObject({
      id: oldId,
      version: 1,
      sourcePath: file,
      sourceHash: sha256Hex("content-v1"),
    });
    expect(oldDoc).not.toHaveProperty("normalizerVersion");
    expect(oldDoc).not.toHaveProperty("parserFingerprint");
    expect(oldDoc).not.toHaveProperty("metadata");
    expect((await instance.listDocuments()).map((doc) => doc.id)).toEqual([oldId]);
    const oldSourceArtifact = path.join(dataDir, "artifacts", "sources", oldId, "report.pdf");
    const oldAssetArtifact = path.join(dataDir, "artifacts", "assets", oldId, "figure.png");
    expect(existsSync(oldSourceArtifact)).toBe(true);
    expect(existsSync(oldAssetArtifact)).toBe(true);

    writeFileSync(file, "content-v2");
    content = "bananas second version content";
    const second = await submit(instance, file);
    expect(second).toMatchObject({ total: 1, ingested: 1, skipped: 0, failed: 0 });
    const newId = second.items[0]?.documentId;
    if (newId === undefined) throw new Error("expected replacement document id");
    expect(newId).not.toBe(oldId);

    expect(await instance.getDocument(oldId)).toBeNull();
    expect(await instance.getDocument(newId)).toMatchObject({
      id: newId,
      version: 2,
      sourcePath: file,
      sourceHash: sha256Hex("content-v2"),
    });
    const documents = await instance.listDocuments();
    expect(documents.map((doc) => doc.id)).toEqual([newId]);
    expect(documents[0]?.version).toBe(2);
    expect(documents[0]).not.toHaveProperty("parserFingerprint");
    expect(documents[0]).not.toHaveProperty("normalizerVersion");
    expect(documents[0]).not.toHaveProperty("metadata");

    expect(existsSync(oldSourceArtifact)).toBe(false);
    expect(existsSync(oldAssetArtifact)).toBe(false);
    expect(existsSync(path.join(dataDir, "artifacts", "sources", newId, "report.pdf"))).toBe(true);
    expect(existsSync(path.join(dataDir, "artifacts", "assets", newId, "figure.png"))).toBe(true);
    expect(vectorStore.points.size).toBe(1);
    expect([...vectorStore.points.values()].every((point) => point.documentId === newId)).toBe(
      true,
    );

    const search = await instance.search("bananas");
    expect(search.hits[0]?.citation.documentId).toBe(newId);
    expect(search.hits[0]?.citation.source.version).toBe(2);
    const oldSearch = await instance.search("apples");
    expect(oldSearch.hits.every((hit) => hit.citation.documentId !== oldId)).toBe(true);

    writeFileSync(file, "content-v3");
    content = "cherries third version content";
    const third = await submit(instance, file);
    const thirdId = third.items[0]?.documentId;
    if (thirdId === undefined) throw new Error("expected third document id");
    expect(thirdId).not.toBe(newId);
    expect(await instance.getDocument(newId)).toBeNull();
    expect(await instance.getDocument(thirdId)).toMatchObject({ version: 3 });
    expect((await instance.listDocuments()).map((doc) => doc.version)).toEqual([3]);
    expect(vectorStore.points.size).toBe(1);
    expect(existsSync(path.join(dataDir, "artifacts", "sources", newId))).toBe(false);
    expect(existsSync(path.join(dataDir, "artifacts", "assets", newId))).toBe(false);
  });

  it("skips same-path same-content without force and keeps the version on force replacement", async () => {
    const file = writeDoc("stable.pdf", "stable-bytes");
    let content = "stable apples content";
    parser.result = (source) => makeResult(source, content);
    const instance = await openRag();

    const first = await submit(instance, file);
    const documentId = first.items[0]?.documentId;
    if (documentId === undefined) throw new Error("expected document id");
    expect(parser.parseCalls).toHaveLength(1);

    const skipped = await submit(instance, file);
    expect(skipped).toMatchObject({ total: 1, ingested: 0, skipped: 1, failed: 0 });
    expect(skipped.items[0]).toEqual({
      path: file,
      status: "skipped",
      documentId,
      cacheHit: true,
      reason: "already_ingested",
    });
    expect(parser.parseCalls).toHaveLength(1);
    expect(await instance.getDocument(documentId)).toMatchObject({ version: 1 });
    expect(await instance.listDocuments()).toHaveLength(1);

    content = "stable apples rewritten content";
    const forced = await submit(instance, file, { force: true });
    expect(forced).toMatchObject({ total: 1, ingested: 1, skipped: 0, failed: 0 });
    expect(forced.items[0]?.documentId).toBe(documentId);
    expect(parser.parseCalls).toHaveLength(2);
    expect(await instance.getDocument(documentId)).toMatchObject({ version: 1 });
    const documents = await instance.listDocuments();
    expect(documents).toHaveLength(1);
    expect(documents[0]?.version).toBe(1);
    expect(vectorStore.points.size).toBe(1);
    const deletedAfterForce = vectorStore.calls.delete.at(-1) ?? [];
    expect(deletedAfterForce).toHaveLength(1);
    expect(deletedAfterForce[0]?.documentId).toBe(documentId);
    expect(deletedAfterForce[0]?.vectorHash).toHaveLength(64);
    const search = await instance.search("rewritten");
    expect(search.hits[0]?.citation.documentId).toBe(documentId);
    expect(search.hits[0]?.citation.source.version).toBe(1);
    expect(search.hits[0]?.content).toContain("rewritten");
  });

  it("keeps sourceHash dedupe semantics for same content at a different path", async () => {
    const firstPath = writeDoc("first.pdf", "shared-bytes");
    const secondPath = writeDoc("second.pdf", "shared-bytes");
    parser.result = (source) => makeResult(source, "shared apples content");
    const instance = await openRag();

    const first = await submit(instance, firstPath);
    const documentId = first.items[0]?.documentId;
    if (documentId === undefined) throw new Error("expected document id");
    expect(parser.parseCalls).toHaveLength(1);

    const second = await submit(instance, secondPath);
    expect(second).toMatchObject({ total: 1, ingested: 0, skipped: 1, failed: 0 });
    expect(second.items[0]).toMatchObject({
      path: secondPath,
      status: "skipped",
      documentId,
      cacheHit: true,
      reason: "already_ingested",
    });
    expect(parser.parseCalls).toHaveLength(1);
    const documents = await instance.listDocuments();
    expect(documents).toHaveLength(1);
    expect(documents[0]).toMatchObject({
      id: documentId,
      version: 1,
      sourcePath: firstPath,
    });
    const search = await instance.search("shared");
    expect(search.hits[0]?.citation.documentId).toBe(documentId);
    expect(search.hits[0]?.citation.source.uri).toBe(firstPath);

    const forced = await submit(instance, secondPath, { force: true });
    expect(forced).toMatchObject({ total: 1, ingested: 0, skipped: 1, failed: 0 });
    expect(forced.items[0]).toMatchObject({ status: "skipped", documentId });
    expect(parser.parseCalls).toHaveLength(1);
    expect(await instance.getDocument(documentId)).toMatchObject({ sourcePath: firstPath });
  });

  it("skips idempotently when a custom Parser declares and returns a custom normalizerVersion", async () => {
    const customParser = new FakeParser({ normalizerVersion: "custom-normalizer-9" });
    customParser.result = (source) =>
      makeResult(source, "custom normalizer apples", { normalizerVersion: "custom-normalizer-9" });
    const instance = await openRag({
      deps: { parser: customParser, vectorStore },
    });
    const file = writeDoc("custom.pdf", "custom-bytes");

    const first = await submit(instance, file);
    expect(first.ingested).toBe(1);
    const documentId = first.items[0]?.documentId;
    if (documentId === undefined) throw new Error("expected document id");
    expect(await instance.getDocument(documentId)).toMatchObject({ version: 1 });
    expect(customParser.parseCalls).toHaveLength(1);

    const second = await submit(instance, file);
    expect(second).toMatchObject({ total: 1, ingested: 0, skipped: 1, failed: 0 });
    expect(second.items[0]).toMatchObject({
      status: "skipped",
      documentId,
      reason: "already_ingested",
      cacheHit: true,
    });
    expect(customParser.parseCalls).toHaveLength(1);

    const mutableParser = customParser as unknown as { normalizerVersion?: string };
    mutableParser.normalizerVersion = "custom-normalizer-10";
    customParser.result = (source) =>
      makeResult(source, "custom normalizer bananas", {
        normalizerVersion: "custom-normalizer-10",
      });
    const reingested = await submit(instance, file);
    expect(reingested).toMatchObject({ total: 1, ingested: 1, skipped: 0, failed: 0 });
    expect(customParser.parseCalls).toHaveLength(2);
    expect(reingested.items[0]?.documentId).toBe(documentId);
    expect(await instance.getDocument(documentId)).toMatchObject({ version: 1 });
    const search = await instance.search("bananas");
    expect(search.hits[0]?.citation.documentId).toBe(documentId);
  });
});
