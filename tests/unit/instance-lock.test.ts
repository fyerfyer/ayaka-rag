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
import { RagLockedError, StorageError } from "../../src/errors.js";
import { RagInstanceLock } from "../../src/storage/instance-lock.js";
import { IngestWriteLock } from "../../src/storage/write-lock.js";

interface LockContent {
  token: string;
  pid: number;
  hostname: string;
  owner: string;
  acquiredAt: string;
}

async function expectError(
  promise: Promise<unknown>,
  errorClass: new (...args: never[]) => Error,
  code?: string,
): Promise<Error> {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(errorClass);
    if (code !== undefined) {
      expect((error as { code?: string }).code).toBe(code);
    }
    return error as Error;
  }
  throw new Error(`Expected rejection with ${errorClass.name}`);
}

describe("RagInstanceLock", () => {
  let tempDir: string;
  let dataDir: string;
  let lockPath: string;

  function makeLock(
    overrides: Partial<ConstructorParameters<typeof RagInstanceLock>[1]> = {},
  ): RagInstanceLock {
    return new RagInstanceLock(dataDir, {
      pid: 1000,
      hostname: "host-a",
      isProcessAlive: (pid) => pid === 1000,
      clock: () => 1_700_000_000_000,
      randomToken: () => "token-1",
      ...overrides,
    });
  }

  function writeExistingLock(content: LockContent): void {
    mkdirSync(dataDir, { recursive: true });
    writeFileSync(lockPath, JSON.stringify(content));
  }

  beforeEach(() => {
    tempDir = mkdtempSync(path.join(os.tmpdir(), "ayaka-instance-lock-"));
    dataDir = path.join(tempDir, "kb");
    lockPath = path.join(dataDir, ".rag.lock");
  });

  afterEach(() => {
    rmSync(tempDir, { recursive: true, force: true });
  });

  it("creates the dataDir, acquires .rag.lock, releases and cleans temp files", async () => {
    const lock = makeLock();
    await lock.acquire("rag:first");
    const content = JSON.parse(readFileSync(lockPath, "utf8")) as LockContent;
    expect(content).toMatchObject({
      token: "token-1",
      pid: 1000,
      hostname: "host-a",
      owner: "rag:first",
      acquiredAt: new Date(1_700_000_000_000).toISOString(),
    });
    expect(readdirSync(dataDir)).toEqual([".rag.lock"]);
    await lock.release();
    expect(existsSync(lockPath)).toBe(false);
    expect(readdirSync(dataDir)).toEqual([]);
  });

  it("rejects a second live holder with RagLockedError and owner info, then allows reopen after release", async () => {
    const first = makeLock();
    const second = makeLock({ randomToken: () => "token-2" });
    await first.acquire("rag:first");
    const error = await expectError(second.acquire("rag:second"), RagLockedError, "rag_locked");
    expect((error as RagLockedError).owner).toMatchObject({
      pid: 1000,
      hostname: "host-a",
      owner: "rag:first",
      acquiredAt: new Date(1_700_000_000_000).toISOString(),
    });
    expect(error.message).toContain("held by rag:first");
    expect(JSON.parse(readFileSync(lockPath, "utf8"))).toMatchObject({ token: "token-1" });

    await first.release();
    expect(existsSync(lockPath)).toBe(false);
    await second.acquire("rag:second");
    expect(JSON.parse(readFileSync(lockPath, "utf8"))).toMatchObject({
      token: "token-2",
      owner: "rag:second",
    });
  });

  it("reclaims a stale lock from a dead PID on the same host", async () => {
    writeExistingLock({
      token: "dead-token",
      pid: 999,
      hostname: "host-a",
      owner: "dead-owner",
      acquiredAt: "2026-12-26T00:00:00.000Z",
    });
    const lock = makeLock({ randomToken: () => "fresh-token" });
    await lock.acquire("live-owner");
    expect(JSON.parse(readFileSync(lockPath, "utf8"))).toMatchObject({
      token: "fresh-token",
      owner: "live-owner",
    });
    await lock.release();
    expect(readdirSync(dataDir)).toEqual([]);
  });

  it("refuses locks held by another host or corrupt lock content without stealing", async () => {
    writeExistingLock({
      token: "other-host-token",
      pid: 999,
      hostname: "host-b",
      owner: "remote-owner",
      acquiredAt: "2026-12-26T00:00:00.000Z",
    });
    const lock = makeLock();
    const hostError = await expectError(lock.acquire("local-owner"), RagLockedError, "rag_locked");
    expect(hostError.message).toContain("host-b");
    expect(hostError.message).toContain("refusing to steal");
    expect((hostError as RagLockedError).owner).toMatchObject({ hostname: "host-b" });
    expect(readFileSync(lockPath, "utf8")).toContain("other-host-token");

    writeFileSync(lockPath, "{not-json");
    const corruptError = await expectError(
      makeLock().acquire("local-owner"),
      RagLockedError,
      "rag_locked",
    );
    expect(corruptError.message).toContain("unreadable");
    expect(readFileSync(lockPath, "utf8")).toBe("{not-json");
    expect(readdirSync(dataDir)).toEqual([".rag.lock"]);
  });

  it("does not delete a lock whose token changed before release", async () => {
    const lock = makeLock();
    await lock.acquire("owner");
    writeExistingLock({
      token: "someone-else",
      pid: 1000,
      hostname: "host-a",
      owner: "other",
      acquiredAt: "2026-12-26T00:00:00.000Z",
    });
    const error = await expectError(lock.release(), StorageError, "lock_release_failed");
    expect(error.message).toContain("token mismatch");
    expect(JSON.parse(readFileSync(lockPath, "utf8"))).toMatchObject({ token: "someone-else" });
  });

  it("keeps .rag.lock independent from .ingest.lock", async () => {
    const instanceLock = makeLock();
    await instanceLock.acquire("rag:owner");
    const ingestLock = new IngestWriteLock(dataDir, {
      pid: 1000,
      hostname: "host-a",
      isProcessAlive: (pid) => pid === 1000,
      clock: () => 1_700_000_000_000,
      randomToken: () => "ingest-token",
    });
    await ingestLock.runExclusive("ingest-engine", async () => {
      expect(readdirSync(dataDir).sort()).toEqual([".ingest.lock", ".rag.lock"]);
    });
    expect(readdirSync(dataDir)).toEqual([".rag.lock"]);
    await instanceLock.release();
    expect(readdirSync(dataDir)).toEqual([]);
  });
});
