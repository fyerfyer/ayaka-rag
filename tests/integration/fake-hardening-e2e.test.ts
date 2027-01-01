import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { VectorStoreError } from "../../src/errors.js";
import { bytes, createDocumentInputsHarness } from "../unit/ingestion/document-inputs-helpers.js";

const harness = createDocumentInputsHarness();

describe("fake end-to-end hardening flows", () => {
  let ctx: Awaited<ReturnType<typeof harness.setup>>;

  beforeEach(async () => {
    ctx = await harness.setup();
  });

  afterEach(async () => {
    await harness.cleanup();
  });

  it("keeps document identity when a batch repeats content and a path switches to another path's hash", async () => {
    const rag = await harness.openRag();
    const firstPath = path.join(ctx.tempDir, "first.pdf");
    const secondPath = path.join(ctx.tempDir, "second.pdf");
    const thirdPath = path.join(ctx.tempDir, "third.pdf");
    const firstBytes = bytes("shared duplicate payload alpha");
    const secondBytes = bytes("distinct payload beta");

    mkdirSync(path.dirname(firstPath), { recursive: true });
    writeFileSync(firstPath, firstBytes);
    writeFileSync(secondPath, firstBytes);
    const batch = await (await rag.submitDocuments([firstPath, secondPath])).wait({
      timeoutMs: 5000,
    });
    expect(batch).toMatchObject({ total: 2, ingested: 1, skipped: 1, failed: 0 });
    const firstId = batch.items[0]?.documentId;
    if (firstId === undefined) throw new Error("expected first document id");
    expect(batch.items[1]).toMatchObject({
      path: secondPath,
      status: "skipped",
      documentId: firstId,
    });
    expect(await rag.listDocuments()).toEqual([
      expect.objectContaining({ id: firstId, sourcePath: firstPath, version: 1 }),
    ]);

    writeFileSync(thirdPath, secondBytes);
    const assigned = await (await rag.submitDocuments(thirdPath)).wait({ timeoutMs: 5000 });
    const thirdId = assigned.items[0]?.documentId;
    if (thirdId === undefined) throw new Error("expected third document id");
    writeFileSync(thirdPath, firstBytes);
    for (const force of [false, true]) {
      const collision = await (await rag.submitDocuments(thirdPath, { force })).wait({
        timeoutMs: 5000,
      });
      expect(collision).toMatchObject({ total: 1, ingested: 0, skipped: 1, failed: 0 });
      expect(collision.items[0]).toMatchObject({
        path: thirdPath,
        status: "skipped",
        documentId: firstId,
      });
    }
    const documents = await rag.listDocuments();
    expect(documents).toHaveLength(2);
    expect(documents.map((document) => [document.id, document.sourcePath])).toEqual(
      expect.arrayContaining([
        [firstId, firstPath],
        [thirdId, thirdPath],
      ]),
    );
    expect(await rag.getDocument(thirdId)).toMatchObject({
      sourcePath: thirdPath,
      version: 1,
    });
  });

  it("cleans artifacts on vector cleanup failure and reconciles orphan vectors via repairIndex", async () => {
    const rag = await harness.openRag();
    const first = await (
      await rag.submitDocuments({
        data: bytes("delete cleanup alpha"),
        filename: "cleanup-a.pdf",
        mimeType: "application/pdf",
      })
    ).wait({ timeoutMs: 5000 });
    const second = await (
      await rag.submitDocuments({
        data: bytes("delete cleanup beta"),
        filename: "cleanup-b.pdf",
        mimeType: "application/pdf",
      })
    ).wait({ timeoutMs: 5000 });
    const firstId = first.items[0]?.documentId;
    const secondId = second.items[0]?.documentId;
    if (firstId === undefined || secondId === undefined) throw new Error("expected ids");

    const cause = new VectorStoreError("delete failed", {
      code: "operation_failed",
      retryable: false,
    });
    ctx.vectorStore.deleteError = cause;
    await expect(rag.deleteDocuments({ documentIds: [firstId] })).rejects.toMatchObject({
      code: "cleanup_failed",
    });
    expect(existsSync(path.join(ctx.dataDir, "artifacts", "sources", firstId))).toBe(false);
    expect(await rag.getDocument(firstId)).toBeNull();
    expect(await rag.getDocument(secondId)).not.toBeNull();
    ctx.vectorStore.deleteError = null;

    const repair = await rag.repairIndex();
    expect(repair).toMatchObject({
      expectedPoints: 1,
      existingPoints: 2,
      orphanPointsDeleted: 1,
      missingPointsReembedded: 0,
    });
    expect((await rag.status()).state).toBe("ready");
  });
});
