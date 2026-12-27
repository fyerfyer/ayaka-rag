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
import { IngestLockedError, StorageError } from "../../src/errors.js";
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

describe("IngestWriteLock", () => {
  let tempDir: string;
  let dataDir: string;
  let lockPath: string;

  function makeLock(
    overrides: Partial<ConstructorParameters<typeof IngestWriteLock>[1]> = {},
  ): IngestWriteLock {
    return new IngestWriteLock(dataDir, {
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
    tempDir = mkdtempSync(path.join(os.tmpdir(), "ayaka-lock-"));
    dataDir = path.join(tempDir, "kb");
    lockPath = path.join(dataDir, ".ingest.lock");
  });

  afterEach(() => {
    rmSync(tempDir, { recursive: true, force: true });
  });

  it("creates the dataDir, acquires, releases and cleans temp files", async () => {
    const lock = makeLock();
    const result = await lock.runExclusive("test-owner", async () => {
      const content = JSON.parse(readFileSync(lockPath, "utf8")) as LockContent;
      expect(content).toMatchObject({
        token: "token-1",
        pid: 1000,
        hostname: "host-a",
        owner: "test-owner",
        acquiredAt: new Date(1_700_000_000_000).toISOString(),
      });
      return "ok";
    });
    expect(result).toBe("ok");
    expect(existsSync(lockPath)).toBe(false);
    const files = readdirSync(dataDir);
    expect(files).toEqual([]);
  });

  it("rejects a second writer with owner details while the lock is held", async () => {
    const first = makeLock();
    const second = makeLock({ randomToken: () => "token-2" });
    let releaseGate: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      releaseGate = resolve;
    });
    let entered: () => void = () => {};
    const enteredPromise = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const firstRun = first.runExclusive("first-owner", async () => {
      entered();
      await gate;
      return 1;
    });
    await enteredPromise;
    const error = await expectError(
      second.runExclusive("second-owner", async () => 2),
      IngestLockedError,
      "ingest_locked",
    );
    expect((error as IngestLockedError).owner).toMatchObject({
      pid: 1000,
      hostname: "host-a",
      owner: "first-owner",
    });
    releaseGate();
    await expect(firstRun).resolves.toBe(1);
    expect(readdirSync(dataDir)).toEqual([]);
  });

  it("releases the lock and preserves the original error when the action fails", async () => {
    const lock = makeLock();
    const boom = new Error("action boom");
    await expect(
      lock.runExclusive("failing-owner", async () => {
        throw boom;
      }),
    ).rejects.toBe(boom);
    expect(readdirSync(dataDir)).toEqual([]);
  });

  it("recovers a stale lock from a dead process on the same host", async () => {
    writeExistingLock({
      token: "dead-token",
      pid: 999,
      hostname: "host-a",
      owner: "dead-owner",
      acquiredAt: "2026-12-26T00:00:00.000Z",
    });
    const lock = makeLock({ randomToken: () => "fresh-token" });
    const result = await lock.runExclusive("live-owner", async () => {
      const content = JSON.parse(readFileSync(lockPath, "utf8")) as LockContent;
      expect(content.token).toBe("fresh-token");
      expect(content.owner).toBe("live-owner");
      return "recovered";
    });
    expect(result).toBe("recovered");
    expect(readdirSync(dataDir)).toEqual([]);
  });

  it("does not steal a lock that was replaced between stale check and takeover", async () => {
    writeExistingLock({
      token: "dead-token",
      pid: 999,
      hostname: "host-a",
      owner: "dead-owner",
      acquiredAt: "2026-12-26T00:00:00.000Z",
    });
    let replaced = false;
    const lock = makeLock({
      randomToken: () => "fresh-token",
      isProcessAlive: (pid) => {
        if (pid === 999 && !replaced) {
          replaced = true;
          writeExistingLock({
            token: "live-token",
            pid: 1000,
            hostname: "host-a",
            owner: "live-owner",
            acquiredAt: "2026-12-26T00:00:01.000Z",
          });
          return false;
        }
        return pid === 1000;
      },
    });
    const error = await expectError(
      lock.runExclusive("local-owner", async () => "nope"),
      IngestLockedError,
    );
    expect((error as IngestLockedError).owner).toMatchObject({ owner: "live-owner" });
    expect(JSON.parse(readFileSync(lockPath, "utf8"))).toMatchObject({ token: "live-token" });
    expect(readdirSync(dataDir)).toEqual([".ingest.lock"]);
  });

  it("refuses locks held by another host or unreadable content", async () => {
    writeExistingLock({
      token: "other-host-token",
      pid: 999,
      hostname: "host-b",
      owner: "remote-owner",
      acquiredAt: "2026-12-26T00:00:00.000Z",
    });
    const lock = makeLock();
    const hostError = await expectError(
      lock.runExclusive("local-owner", async () => "nope"),
      IngestLockedError,
    );
    expect(hostError.message).toContain("host-b");
    expect(hostError.message).toContain("refusing to steal");
    expect(readFileSync(lockPath, "utf8")).toContain("other-host-token");

    writeFileSync(lockPath, "{not-json");
    const corruptError = await expectError(
      lock.runExclusive("local-owner", async () => "nope"),
      IngestLockedError,
    );
    expect(corruptError.message).toContain("unreadable");
    expect((corruptError as IngestLockedError).retryable).toBe(false);
    expect(readFileSync(lockPath, "utf8")).toBe("{not-json");
  });

  it("does not delete a lock whose token changed before release", async () => {
    const lock = makeLock();
    const error = await expectError(
      lock.runExclusive("owner", async () => {
        writeExistingLock({
          token: "someone-else",
          pid: 1000,
          hostname: "host-a",
          owner: "other",
          acquiredAt: "2026-12-26T00:00:00.000Z",
        });
        return "done";
      }),
      StorageError,
      "lock_release_failed",
    );
    expect(error.message).toContain("token mismatch");
    expect(JSON.parse(readFileSync(lockPath, "utf8"))).toMatchObject({
      token: "someone-else",
    });
  });

  it("prefers the action error over a release error", async () => {
    const lock = makeLock();
    const boom = new Error("original action error");
    await expect(
      lock.runExclusive("owner", async () => {
        writeExistingLock({
          token: "replaced",
          pid: 1000,
          hostname: "host-a",
          owner: "other",
          acquiredAt: "2026-12-26T00:00:00.000Z",
        });
        throw boom;
      }),
    ).rejects.toBe(boom);
  });
});
