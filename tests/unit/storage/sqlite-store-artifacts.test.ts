import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { InvalidArgumentError } from "../../../src/errors.js";
import { ArtifactStore, assignUniqueImageAssetNames } from "../../../src/storage/artifacts.js";
import { createArtifactHarness } from "./sqlite-store-helpers.js";

const harness = createArtifactHarness();

let workDir: string;

describe("ArtifactStore", () => {
  beforeEach(() => {
    const ctx = harness.setup();
    workDir = ctx.workDir;
  });

  afterEach(() => harness.cleanup());

  it("saves sources atomically with sanitized filenames and trailing absolute paths", () => {
    const dataDir = path.join(workDir, "data");
    const artifacts = new ArtifactStore(dataDir);
    expect(artifacts.parseCacheDir).toBe(path.join(path.resolve(dataDir), "cache", "mineru"));

    const bytes = new Uint8Array([1, 2, 3, 4]);
    const saved = artifacts.saveSource("doc-abc", "report.pdf", bytes);
    expect(path.isAbsolute(saved)).toBe(true);
    expect(saved).toBe(
      path.join(path.resolve(dataDir), "artifacts", "sources", "doc-abc", "report.pdf"),
    );
    expect(new Uint8Array(readFileSync(saved))).toEqual(bytes);

    const traversal = artifacts.saveSource("doc-abc", "../../../etc/passwd", new Uint8Array([9]));
    const docDir = path.join(path.resolve(dataDir), "artifacts", "sources", "doc-abc");
    expect(path.dirname(traversal)).toBe(docDir);
    expect(path.basename(traversal)).toBe("passwd");
    expect(readFileSync(traversal)[0]).toBe(9);

    const windowsTraversal = artifacts.saveSource(
      "doc-abc",
      "..\\..\\win.pdf",
      new Uint8Array([7]),
    );
    expect(path.dirname(windowsTraversal)).toBe(docDir);
    expect(path.basename(windowsTraversal)).toBe("win.pdf");

    const emptyName = artifacts.saveSource("doc-abc", "", new Uint8Array([5]));
    expect(emptyName).toBe(path.join(docDir, "source.bin"));
    const dotsName = artifacts.saveSource("doc-abc", "..", new Uint8Array([6]));
    expect(dotsName).toBe(path.join(docDir, "source.bin"));
    expect(readFileSync(dotsName)[0]).toBe(6);

    const escapedDoc = artifacts.saveSource("../doc-escape", "file.txt", new Uint8Array([8]));
    const sourcesDir = path.join(path.resolve(dataDir), "artifacts", "sources");
    expect(path.dirname(path.dirname(escapedDoc))).toBe(sourcesDir);
    expect(path.basename(path.dirname(escapedDoc))).toBe("doc-escape");

    artifacts.saveSource("doc-abc", "report.pdf", new Uint8Array([42]));
    expect(readFileSync(saved)[0]).toBe(42);
    expect(readdirSync(docDir).some((name) => name.endsWith(".tmp"))).toBe(false);
  });

  it("saves image assets under the document asset directory atomically", () => {
    const dataDir = path.join(workDir, "data");
    const artifacts = new ArtifactStore(dataDir);
    artifacts.saveImageAssets("doc-img", [
      { blockId: "b1", name: "figure.png", mimeType: "image/png", data: new Uint8Array([1, 2, 3]) },
      {
        blockId: "b2",
        name: "../nested/fig2.jpg",
        mimeType: "image/jpeg",
        data: new Uint8Array([4, 5]),
      },
      { blockId: "b3", name: "", mimeType: "image/png", data: new Uint8Array([9]) },
    ]);

    const assetDir = path.join(path.resolve(dataDir), "artifacts", "assets", "doc-img");
    expect(readdirSync(assetDir).sort()).toEqual(["fig2.jpg", "figure.png", "source.bin"]);
    expect(new Uint8Array(readFileSync(path.join(assetDir, "figure.png")))).toEqual(
      new Uint8Array([1, 2, 3]),
    );
    expect(new Uint8Array(readFileSync(path.join(assetDir, "fig2.jpg")))).toEqual(
      new Uint8Array([4, 5]),
    );
    expect(new Uint8Array(readFileSync(path.join(assetDir, "source.bin")))).toEqual(
      new Uint8Array([9]),
    );

    artifacts.saveImageAssets("doc-empty", []);
    expect(
      readdirSync(path.join(path.resolve(dataDir), "artifacts", "assets", "doc-empty")),
    ).toEqual([]);
  });

  it("assigns deterministic unique image asset names without overwriting earlier assets", () => {
    const input = [
      { blockId: "b1", name: "a/fig.png", mimeType: "image/png", data: new Uint8Array([1]) },
      { blockId: "b2", name: "b/fig.png", mimeType: "image/png", data: new Uint8Array([2]) },
      { blockId: "b3", name: "c/fig-2.png", mimeType: "image/png", data: new Uint8Array([3]) },
      { blockId: "b4", name: "fig/1.png", mimeType: "image/png", data: new Uint8Array([4]) },
      { blockId: "b5", name: "d/noext", mimeType: "image/png", data: new Uint8Array([5]) },
      { blockId: "b6", name: "e/noext", mimeType: "image/png", data: new Uint8Array([6]) },
      { blockId: "b7", name: "", mimeType: "image/png", data: new Uint8Array([7]) },
      { blockId: "b8", name: "../", mimeType: "image/png", data: new Uint8Array([8]) },
    ];
    const assigned = assignUniqueImageAssetNames(input);
    expect(assigned.map((asset) => asset.name)).toEqual([
      "fig.png",
      "fig-2.png",
      "fig-3.png",
      "1.png",
      "noext",
      "noext-2",
      "source.bin",
      "source-2.bin",
    ]);
    expect(assigned.map((asset) => asset.blockId)).toEqual([
      "b1",
      "b2",
      "b3",
      "b4",
      "b5",
      "b6",
      "b7",
      "b8",
    ]);
    for (let index = 0; index < input.length; index += 1) {
      expect(assigned[index]?.data).toBe(input[index]?.data);
    }
    expect(input.map((asset) => asset.name)).toEqual([
      "a/fig.png",
      "b/fig.png",
      "c/fig-2.png",
      "fig/1.png",
      "d/noext",
      "e/noext",
      "",
      "../",
    ]);
    expect(assignUniqueImageAssetNames(assigned).map((asset) => asset.name)).toEqual(
      assigned.map((asset) => asset.name),
    );
  });

  it("reads image assets safely with extension MIME mapping and rejects unsafe segments", () => {
    const dataDir = path.join(workDir, "data");
    const artifacts = new ArtifactStore(dataDir);
    artifacts.saveImageAssets("doc-read", [
      { blockId: "b1", name: "figure.png", mimeType: "image/png", data: new Uint8Array([1]) },
      { blockId: "b2", name: "photo.jpg", mimeType: "image/jpeg", data: new Uint8Array([2]) },
      { blockId: "b3", name: "photo.jpeg", mimeType: "image/jpeg", data: new Uint8Array([3]) },
      { blockId: "b4", name: "shot.webp", mimeType: "image/webp", data: new Uint8Array([4]) },
      { blockId: "b5", name: "bitmap.bmp", mimeType: "image/bmp", data: new Uint8Array([5]) },
      {
        blockId: "b6",
        name: "blob.bin",
        mimeType: "application/octet-stream",
        data: new Uint8Array([6]),
      },
    ]);

    const png = artifacts.readImageAsset("doc-read", "figure.png");
    expect(png).toMatchObject({ name: "figure.png", mimeType: "image/png" });
    expect(png?.data).toEqual(new Uint8Array([1]));
    expect(artifacts.readImageAsset("doc-read", "photo.jpg")).toMatchObject({
      name: "photo.jpg",
      mimeType: "image/jpeg",
    });
    expect(artifacts.readImageAsset("doc-read", "photo.jpeg")).toMatchObject({
      name: "photo.jpeg",
      mimeType: "image/jpeg",
    });
    expect(artifacts.readImageAsset("doc-read", "shot.webp")).toMatchObject({
      name: "shot.webp",
      mimeType: "image/webp",
    });
    expect(artifacts.readImageAsset("doc-read", "bitmap.bmp")).toMatchObject({
      name: "bitmap.bmp",
      mimeType: "image/bmp",
    });
    expect(artifacts.readImageAsset("doc-read", "blob.bin")).toMatchObject({
      name: "blob.bin",
      mimeType: "application/octet-stream",
    });
    expect(artifacts.readImageAsset("doc-read", "missing.png")).toBeNull();
    expect(artifacts.readImageAsset("doc-missing", "figure.png")).toBeNull();

    for (const [documentId, assetName] of [
      ["../escape", "figure.png"],
      ["doc-read", "../figure.png"],
      ["doc-read", "..\\figure.png"],
      ["doc-read", ".."],
      ["", "figure.png"],
      ["doc-read", ""],
      ["doc-read", "a/b.png"],
      ["doc-read", "bad\u0000.png"],
      ["doc-read\u0001", "figure.png"],
    ] as Array<[string, string]>) {
      expect(() => artifacts.readImageAsset(documentId, assetName)).toThrow(InvalidArgumentError);
    }
  });

  it("removes source and image artifact directories for one document safely", () => {
    const dataDir = path.join(workDir, "data");
    const artifacts = new ArtifactStore(dataDir);
    const resolvedDataDir = path.resolve(dataDir);
    artifacts.saveSource("doc-remove", "source.pdf", new Uint8Array([1]));
    artifacts.saveImageAssets("doc-remove", [
      { blockId: "b1", name: "figure.png", mimeType: "image/png", data: new Uint8Array([2]) },
    ]);
    artifacts.saveSource("doc-keep", "keep.pdf", new Uint8Array([3]));
    artifacts.saveImageAssets("doc-keep", [
      { blockId: "b2", name: "keep.png", mimeType: "image/png", data: new Uint8Array([4]) },
    ]);

    artifacts.removeDocumentArtifacts("doc-remove");
    expect(existsSync(path.join(resolvedDataDir, "artifacts", "sources", "doc-remove"))).toBe(
      false,
    );
    expect(existsSync(path.join(resolvedDataDir, "artifacts", "assets", "doc-remove"))).toBe(false);
    expect(existsSync(path.join(resolvedDataDir, "artifacts", "sources", "doc-keep"))).toBe(true);
    expect(existsSync(path.join(resolvedDataDir, "artifacts", "assets", "doc-keep"))).toBe(true);
    expect(() => artifacts.removeDocumentArtifacts("doc-remove")).not.toThrow();
    for (const invalid of ["../escape", "doc/remove", "", ".."]) {
      expect(() => artifacts.removeDocumentArtifacts(invalid)).toThrow(InvalidArgumentError);
    }
  });

  it("rejects symlink and directory assets when reading image assets", () => {
    const dataDir = path.join(workDir, "data");
    const artifacts = new ArtifactStore(dataDir);
    artifacts.saveImageAssets("doc-safe", [
      { blockId: "b1", name: "ok.png", mimeType: "image/png", data: new Uint8Array([1]) },
    ]);
    const assetDir = path.join(path.resolve(dataDir), "artifacts", "assets", "doc-safe");
    const outside = path.join(workDir, "outside-secret.txt");
    writeFileSync(outside, "secret");
    symlinkSync(outside, path.join(assetDir, "link.png"));
    mkdirSync(path.join(assetDir, "dir.png"));

    expect(artifacts.readImageAsset("doc-safe", "ok.png")?.data).toEqual(new Uint8Array([1]));
    expect(artifacts.readImageAsset("doc-safe", "link.png")).toBeNull();
    expect(artifacts.readImageAsset("doc-safe", "dir.png")).toBeNull();
    expect(artifacts.readImageAsset("doc-safe", "missing.png")).toBeNull();
  });
});
