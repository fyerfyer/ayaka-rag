import { existsSync, writeFileSync } from "node:fs";
import path from "node:path";
import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Block } from "../../../src/adapters.js";
import {
  makeBlockId,
  makeFigureId,
  makeTableCellId,
  makeTableId,
} from "../../../src/domain/ids.js";
import { AyakaRagError, InvalidArgumentError } from "../../../src/errors.js";
import type { FakeParser } from "../../fakes/fake-parser.js";
import type { FakeVectorStore } from "../../fakes/fake-vector-store.js";
import {
  commitLegacyDuplicate,
  createDocumentLifecycleHarness,
  expectError,
  mediaResult,
  textResult,
} from "./document-lifecycle-helpers.js";

const harness = createDocumentLifecycleHarness();
const { openRag, writeDoc, submit } = harness;

let dataDir: string;
let parser: FakeParser;
let vectorStore: FakeVectorStore;

describe("document lifecycle and resolution APIs", () => {
  beforeEach(async () => {
    const ctx = await harness.setup();
    dataDir = ctx.dataDir;
    parser = ctx.parser;
    vectorStore = ctx.vectorStore;
  });

  afterEach(async () => await harness.cleanup());

  it("serves document, table, and media resolution with validation and null misses", async () => {
    const file = writeDoc("media.pdf", "media-bytes");
    parser.result = (source) => mediaResult(source);
    const instance = await openRag();
    const report = await submit(instance, file);
    const documentId = report.items[0]?.documentId;
    if (documentId === undefined) throw new Error("expected document id");

    const documents = await instance.listDocuments();
    expect(documents.map((doc) => doc.id)).toEqual([documentId]);
    expect(documents[0]).toMatchObject({ id: documentId, version: 1, sourcePath: file });
    expect(await instance.getDocument(documentId)).toEqual(documents[0]);
    expect(await instance.getDocument("doc-missing")).toBeNull();

    const tableId = makeTableId(documentId, 1, 0);
    const resolvedTable = await instance.getTable(tableId);
    expect(resolvedTable?.table).toMatchObject({
      id: tableId,
      documentId,
      caption: "Summary",
      nRows: 2,
      nCols: 2,
      markdown: "| Metric | Values |\n|---|---|\n| Revenue | 100 |",
    });
    expect(resolvedTable?.cells.map((cell) => cell.id)).toEqual([
      makeTableCellId(tableId, 0, 0),
      makeTableCellId(tableId, 0, 1),
      makeTableCellId(tableId, 1, 0),
      makeTableCellId(tableId, 1, 1),
    ]);
    expect(resolvedTable?.cells[3]).toMatchObject({
      text: "100",
      numberValue: 100,
      rowHeaderPath: ["Revenue"],
      colHeaderPath: ["Values"],
    });
    expect(await instance.getTable("t-missing")).toBeNull();

    const asset = await instance.getMedia(documentId, "figure.png");
    expect(asset).toMatchObject({
      documentId,
      name: "figure.png",
      mimeType: "image/png",
    });
    expect(asset?.data).toEqual(new Uint8Array([9, 8, 7]));
    expect(await instance.getMedia(documentId, "missing.png")).toBeNull();
    expect(await instance.getMedia("doc-missing", "figure.png")).toBeNull();

    for (const [documentIdInput, assetName] of [
      ["", "figure.png"],
      ["   ", "figure.png"],
      ["../doc", "figure.png"],
      ["doc/../other", "figure.png"],
      [documentId, ""],
      [documentId, "  "],
      [documentId, "../figure.png"],
      [documentId, "..\\figure.png"],
      [documentId, ".."],
      [documentId, "/etc/passwd"],
      [documentId, "bad\u0000name"],
      [documentId, "bad\nname"],
      [123 as unknown as string, "figure.png"],
      [documentId, 42 as unknown as string],
    ] as Array<[string, string]>) {
      await expectError(instance.getMedia(documentIdInput, assetName), InvalidArgumentError);
    }
    for (const invalidId of ["", "   ", 123 as unknown as string]) {
      await expectError(instance.getDocument(invalidId), InvalidArgumentError);
      await expectError(instance.getTable(invalidId), InvalidArgumentError);
    }
  });

  it("rejects all new lifecycle/resolution APIs after close", async () => {
    const instance = await openRag();
    await instance.close();
    harness.currentRag = null;
    for (const call of [
      () => instance.listDocuments(),
      () => instance.getDocument("doc-1"),
      () => instance.deleteDocuments({ documentIds: ["doc-1"] }),
      () => instance.getTable("t-1"),
      () => instance.getMedia("doc-1", "figure.png"),
    ]) {
      const error = await expectError(call(), AyakaRagError, "closed");
      expect(error.message).toContain("closed");
    }
  });

  it("removes all legacy v2 duplicate documents sharing a source_path by path", async () => {
    const file = writeDoc("legacy.pdf", "legacy-v1-bytes");
    parser.result = (source) => textResult(source, "current legacy content");
    const firstRag = await openRag();
    const report = await submit(firstRag, file);
    const currentId = report.items[0]?.documentId;
    if (currentId === undefined) throw new Error("expected current document id");
    await firstRag.close();
    harness.currentRag = null;
    const legacy = await commitLegacyDuplicate(dataDir, file, "old legacy content");

    const instance = await openRag();
    expect((await instance.listDocuments()).map((doc) => doc.id).sort()).toEqual(
      [currentId, legacy.id].sort(),
    );
    const result = await instance.deleteDocuments({ paths: [file] });
    expect(result.deleted.map((item) => item.documentId).sort()).toEqual(
      [currentId, legacy.id].sort(),
    );
    expect(result.missing).toEqual([]);
    expect(await instance.listDocuments()).toEqual([]);
    const deletedVectorDocs = vectorStore.calls.delete.flat().map((ref) => ref.documentId);
    expect(deletedVectorDocs).toEqual(expect.arrayContaining([currentId, legacy.id]));
    expect((await instance.status()).state).toBe("empty");
  });

  it("replaces all legacy v2 duplicate documents sharing a source_path on re-ingest", async () => {
    const file = writeDoc("legacy-update.pdf", "legacy-update-v1");
    parser.result = (source) => textResult(source, "initial legacy update content");
    const firstRag = await openRag();
    const report = await submit(firstRag, file);
    const oldCurrentId = report.items[0]?.documentId;
    if (oldCurrentId === undefined) throw new Error("expected current document id");
    await firstRag.close();
    harness.currentRag = null;
    const legacy = await commitLegacyDuplicate(dataDir, file, "stale legacy content");

    writeFileSync(file, "legacy-update-v2");
    parser.result = (source) => textResult(source, "fresh replacement content");
    const instance = await openRag();
    const second = await submit(instance, file);
    const newId = second.items[0]?.documentId;
    if (newId === undefined) throw new Error("expected replacement document id");
    expect(newId).not.toBe(oldCurrentId);
    expect(newId).not.toBe(legacy.id);
    expect(await instance.getDocument(oldCurrentId)).toBeNull();
    expect(await instance.getDocument(legacy.id)).toBeNull();
    const documents = await instance.listDocuments();
    expect(documents).toHaveLength(1);
    expect(documents[0]).toMatchObject({ id: newId, version: 2, sourcePath: file });
    const deletedVectorDocs = vectorStore.calls.delete.flat().map((ref) => ref.documentId);
    expect(deletedVectorDocs).toEqual(expect.arrayContaining([oldCurrentId, legacy.id]));
    expect(existsSync(path.join(dataDir, "artifacts", "sources", oldCurrentId))).toBe(false);
    expect([...vectorStore.points.values()].every((point) => point.documentId === newId)).toBe(
      true,
    );
  });

  it("canonicalizes custom Parser image asset names consistently for citation and getMedia", async () => {
    const file = writeDoc("asset-name.pdf", "asset-name-bytes");
    parser.result = (source) => {
      const imageBlockId = makeBlockId(source.documentId, 1, 0);
      return {
        ...textResult(source, "unused"),
        blocks: [
          {
            id: imageBlockId,
            documentId: source.documentId,
            pageIndex: 1,
            orderIndex: 0,
            type: "image",
            text: "alpha diagram caption",
            sectionPath: ["Figures"],
            bbox: null,
            level: null,
            metadata: {
              figureId: makeFigureId(source.documentId, 1, 0),
              image_asset: "fig/1.png",
            },
          },
        ],
        imageAssets: [
          {
            blockId: imageBlockId,
            name: "fig/1.png",
            mimeType: "image/png",
            data: new Uint8Array([7, 6, 5]),
          },
        ],
      };
    };
    const instance = await openRag();
    const report = await submit(instance, file);
    const documentId = report.items[0]?.documentId;
    if (documentId === undefined) throw new Error("expected document id");
    const result = await instance.search("alpha diagram", { topK: 1 });
    const media = result.hits[0]?.citation.media?.[0];
    expect(media?.assetName).toBe("1.png");
    const asset = await instance.getMedia(documentId, media?.assetName ?? "");
    expect(asset).toMatchObject({ documentId, name: "1.png", mimeType: "image/png" });
    expect(asset?.data).toEqual(new Uint8Array([7, 6, 5]));
  });

  it("assigns unique names to conflicting Parser image assets without overwriting bytes", async () => {
    const file = writeDoc("asset-conflict.pdf", "asset-conflict-bytes");
    const specs = [
      { name: "a/fig.png", text: "alpha diagram caption", bytes: new Uint8Array([7, 6, 5]) },
      { name: "b/fig.png", text: "beta diagram caption", bytes: new Uint8Array([4, 3, 2]) },
      { name: "c/fig-2.png", text: "gamma diagram caption", bytes: new Uint8Array([1, 9, 8]) },
    ];
    parser.result = (source) => {
      const blocks: Block[] = specs.map((spec, index) => ({
        id: makeBlockId(source.documentId, 1, index),
        documentId: source.documentId,
        pageIndex: 1,
        orderIndex: index,
        type: "image",
        text: spec.text,
        sectionPath: ["Figures"],
        bbox: null,
        level: null,
        metadata: {
          figureId: makeFigureId(source.documentId, 1, index),
          image_asset: spec.name,
        },
      }));
      return {
        ...textResult(source, "unused"),
        blocks,
        imageAssets: specs.map((spec, index) => ({
          blockId: blocks[index]?.id ?? "",
          name: spec.name,
          mimeType: "image/png",
          data: spec.bytes,
        })),
      };
    };
    const instance = await openRag();
    const report = await submit(instance, file);
    const documentId = report.items[0]?.documentId;
    if (documentId === undefined) throw new Error("expected document id");

    const expectedAssets = [
      {
        blockId: makeBlockId(documentId, 1, 0),
        assetName: "fig.png",
        query: "alpha diagram",
        bytes: specs[0]?.bytes,
      },
      {
        blockId: makeBlockId(documentId, 1, 1),
        assetName: "fig-2.png",
        query: "beta diagram",
        bytes: specs[1]?.bytes,
      },
      {
        blockId: makeBlockId(documentId, 1, 2),
        assetName: "fig-3.png",
        query: "gamma diagram",
        bytes: specs[2]?.bytes,
      },
    ];
    const db = new Database(path.join(dataDir, "ayaka.sqlite3"));
    try {
      for (const expected of expectedAssets) {
        const row = db
          .prepare("SELECT metadata_json FROM blocks WHERE id = ?")
          .get(expected.blockId) as { metadata_json: string } | undefined;
        expect(row, expected.blockId).toBeDefined();
        const metadata = JSON.parse(row?.metadata_json ?? "{}") as Record<string, unknown>;
        expect(metadata.image_asset, expected.blockId).toBe(expected.assetName);

        const result = await instance.search(expected.query, { topK: 5 });
        const hit = result.hits.find(
          (candidate) => candidate.citation.media?.[0]?.blockId === expected.blockId,
        );
        const media = hit?.citation.media?.[0];
        expect(media?.blockId, expected.query).toBe(expected.blockId);
        expect(media?.assetName, expected.query).toBe(expected.assetName);
        expect(media?.mimeType, expected.query).toBe("image/png");
        const asset = await instance.getMedia(documentId, expected.assetName);
        expect(asset).toMatchObject({
          documentId,
          name: expected.assetName,
          mimeType: "image/png",
        });
        expect(asset?.data).toEqual(expected.bytes);
      }
    } finally {
      db.close();
    }
  });
});
