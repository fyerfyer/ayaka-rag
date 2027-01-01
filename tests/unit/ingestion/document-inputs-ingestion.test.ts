import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { UserMetadata } from "../../../src/contracts/documents.js";
import { sha256Hex } from "../../../src/domain/ids.js";
import type { FakeParser } from "../../fakes/fake-parser.js";
import { bytes, createDocumentInputsHarness, stagedFiles } from "./document-inputs-helpers.js";

const harness = createDocumentInputsHarness();
const { openRag } = harness;

let tempDir: string;
let dataDir: string;
let parser: FakeParser;

describe("document inputs end to end", () => {
  beforeEach(async () => {
    const ctx = await harness.setup();
    tempDir = ctx.tempDir;
    dataDir = ctx.dataDir;
    parser = ctx.parser;
  });

  afterEach(async () => await harness.cleanup());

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
      userMetadata: metadata,
    });
    expect(document).not.toHaveProperty("parserFingerprint");
    expect(document).not.toHaveProperty("normalizerVersion");
    expect(document).not.toHaveProperty("metadata");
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

  it("keeps indexVersion for metadata-only updates and same-content forced re-parses", async () => {
    const instance = await openRag();
    const content = bytes("index version stable content");
    const first = await (
      await instance.submitDocuments({
        data: content,
        filename: "version-stable.pdf",
        metadata: { tenant: "v1" },
      })
    ).wait({ timeoutMs: 5000 });
    const documentId = first.items[0]?.documentId;
    if (documentId === undefined) throw new Error("expected documentId");
    const before = await instance.status();
    expect(before.state).toBe("ready");

    const metadataReport = await (
      await instance.submitDocuments({
        data: content,
        filename: "version-stable.pdf",
        metadata: { tenant: "v2" },
      })
    ).wait({ timeoutMs: 5000 });
    expect(metadataReport).toMatchObject({ total: 1, ingested: 1, skipped: 0, failed: 0 });
    const afterMetadata = await instance.status();
    expect(afterMetadata.indexVersion).toBe(before.indexVersion);
    expect(afterMetadata.counts).toEqual(before.counts);
    expect(await instance.getDocument(documentId)).toMatchObject({
      version: 1,
      userMetadata: { tenant: "v2" },
    });

    const forcedReport = await (
      await instance.submitDocuments(
        { data: content, filename: "version-stable.pdf", metadata: { tenant: "v2" } },
        { force: true },
      )
    ).wait({ timeoutMs: 5000 });
    expect(forcedReport).toMatchObject({ total: 1, ingested: 1, skipped: 0, failed: 0 });
    const afterForce = await instance.status();
    expect(afterForce.indexVersion).toBe(before.indexVersion);
    expect(await instance.getDocument(documentId)).toMatchObject({
      version: 1,
      userMetadata: { tenant: "v2" },
    });
  });

  it("skips duplicate content within the same batch and preserves the first path", async () => {
    const instance = await openRag();
    const docsDir = path.join(tempDir, "same-batch");
    mkdirSync(docsDir, { recursive: true });
    const firstPath = path.join(docsDir, "first.pdf");
    const secondPath = path.join(docsDir, "second.pdf");
    const sameContent = "same-batch duplicate content alpha";
    writeFileSync(firstPath, sameContent);
    writeFileSync(secondPath, sameContent);

    const report = await (await instance.submitDocuments([firstPath, secondPath])).wait({
      timeoutMs: 5000,
    });
    expect(report).toMatchObject({ total: 2, ingested: 1, skipped: 1, failed: 0 });
    expect(report.items[0]).toMatchObject({
      path: firstPath,
      status: "ingested",
      filename: "first.pdf",
    });
    const firstId = report.items[0]?.documentId;
    if (firstId === undefined) throw new Error("expected first document id");
    expect(report.items[1]).toMatchObject({
      path: secondPath,
      status: "skipped",
      documentId: firstId,
      reason: "already_ingested",
    });

    const documents = await instance.listDocuments();
    expect(documents).toHaveLength(1);
    expect(documents[0]).toMatchObject({
      id: firstId,
      sourcePath: firstPath,
      filename: "first.pdf",
      version: 1,
    });
    expect(stagedFiles(dataDir)).toEqual([]);
  });

  it("does not relocate or delete existing documents when a path changes to another path's content", async () => {
    const instance = await openRag();
    const docsDir = path.join(tempDir, "cross-path");
    mkdirSync(docsDir, { recursive: true });
    const pathA = path.join(docsDir, "a.pdf");
    const pathB = path.join(docsDir, "b.pdf");
    writeFileSync(pathA, "content H1 alpha");
    writeFileSync(pathB, "content H2 beta");

    const first = await (await instance.submitDocuments([pathA, pathB])).wait({ timeoutMs: 5000 });
    expect(first).toMatchObject({ total: 2, ingested: 2, skipped: 0, failed: 0 });
    const idA = first.items[0]?.documentId;
    const idB = first.items[1]?.documentId;
    if (idA === undefined || idB === undefined) throw new Error("expected document ids");

    writeFileSync(pathB, "content H1 alpha");
    for (const force of [false, true]) {
      const collision = await (await instance.submitDocuments([pathB], { force })).wait({
        timeoutMs: 5000,
      });
      expect(collision).toMatchObject({ total: 1, ingested: 0, skipped: 1, failed: 0 });
      expect(collision.items[0]).toMatchObject({
        path: pathB,
        status: "skipped",
        documentId: idA,
        reason: "already_ingested",
      });
    }

    const documents = await instance.listDocuments();
    expect(
      documents
        .map((document) => ({
          id: document.id,
          sourcePath: document.sourcePath,
          sourceHash: document.sourceHash,
          version: document.version,
        }))
        .sort((left, right) => (left.sourcePath < right.sourcePath ? -1 : 1)),
    ).toEqual([
      { id: idA, sourcePath: pathA, sourceHash: sha256Hex("content H1 alpha"), version: 1 },
      { id: idB, sourcePath: pathB, sourceHash: sha256Hex("content H2 beta"), version: 1 },
    ]);
    expect(await instance.getDocument(idA)).toMatchObject({
      sourcePath: pathA,
      filename: "a.pdf",
    });
    expect(await instance.getDocument(idB)).toMatchObject({
      sourcePath: pathB,
      filename: "b.pdf",
    });
  });
});
