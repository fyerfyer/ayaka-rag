import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ArtifactStore } from "../../../src/storage/artifacts.js";

describe("ArtifactStore.sweepUnreferencedStagedSubmissions", () => {
  let tempDir: string;
  let dataDir: string;
  let artifacts: ArtifactStore;

  beforeEach(() => {
    tempDir = mkdtempSync(path.join(os.tmpdir(), "ayaka-rag-artifacts-sweep-"));
    dataDir = path.join(tempDir, "kb");
    artifacts = new ArtifactStore(dataDir);
  });

  afterEach(() => {
    rmSync(tempDir, { recursive: true, force: true });
  });

  it("removes only unreferenced staged directories and leaves caches/artifacts untouched", () => {
    const referenced = artifacts.stageSubmission("kept.pdf", new Uint8Array([1, 2, 3]));
    const orphan = artifacts.stageSubmission("orphan.pdf", new Uint8Array([4, 5, 6]));
    const submissionsRoot = path.join(dataDir, "cache", "submissions");
    mkdirSync(path.join(submissionsRoot, "stray-directory"), { recursive: true });
    writeFileSync(path.join(submissionsRoot, "loose-file"), "ignore");
    const parseCacheFile = path.join(dataDir, "cache", "mineru", "entry.json");
    mkdirSync(path.dirname(parseCacheFile), { recursive: true });
    writeFileSync(parseCacheFile, "{}");
    const sourceArtifact = path.join(dataDir, "artifacts", "sources", "doc-1", "file.pdf");
    mkdirSync(path.dirname(sourceArtifact), { recursive: true });
    writeFileSync(sourceArtifact, "source");

    artifacts.sweepUnreferencedStagedSubmissions(
      new Set([referenced, path.join(tempDir, "outside", "not-staged.pdf")]),
    );

    expect(existsSync(referenced)).toBe(true);
    expect(existsSync(orphan)).toBe(false);
    expect(existsSync(path.dirname(orphan))).toBe(false);
    expect(existsSync(path.join(submissionsRoot, "stray-directory"))).toBe(false);
    expect(existsSync(path.join(submissionsRoot, "loose-file"))).toBe(true);
    expect(existsSync(parseCacheFile)).toBe(true);
    expect(existsSync(sourceArtifact)).toBe(true);
  });

  it("is a no-op when the submissions directory does not exist", () => {
    expect(() => artifacts.sweepUnreferencedStagedSubmissions(new Set())).not.toThrow();
  });
});
