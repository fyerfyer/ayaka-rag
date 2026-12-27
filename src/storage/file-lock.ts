import { randomUUID } from "node:crypto";
import { link, mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { StorageError } from "../errors.js";

export interface LockFileDeps {
  pid?: number;
  hostname?: string;
  isProcessAlive?: (pid: number) => boolean;
  clock?: () => number;
  randomToken?: () => string;
}

interface LockFileContent {
  token: string;
  pid: number;
  hostname: string;
  owner: string;
  acquiredAt: string;
}

interface LockOwnerInfo {
  pid?: number;
  hostname?: string;
  owner?: string;
  acquiredAt?: string;
}

interface LockConflictOptions {
  owner?: LockOwnerInfo;
  retryable?: boolean;
  cause?: unknown;
}

interface LockFileOptions {
  label: string;
  deps?: LockFileDeps;
  createConflictError: (message: string, options?: LockConflictOptions) => Error;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseLockContent(raw: string): LockFileContent | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!isRecord(parsed)) return null;
  const { token, pid, hostname, owner, acquiredAt } = parsed;
  if (
    typeof token !== "string" ||
    token.length === 0 ||
    typeof pid !== "number" ||
    !Number.isInteger(pid) ||
    pid <= 0 ||
    typeof hostname !== "string" ||
    hostname.length === 0 ||
    typeof owner !== "string" ||
    owner.length === 0 ||
    typeof acquiredAt !== "string" ||
    acquiredAt.length === 0
  ) {
    return null;
  }
  return { token, pid, hostname, owner, acquiredAt };
}

function defaultIsProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ESRCH") return false;
    if (code === "EPERM") return true;
    throw error;
  }
}

function isEexist(error: unknown): boolean {
  return (error as NodeJS.ErrnoException | undefined)?.code === "EEXIST";
}

function isEnoent(error: unknown): boolean {
  return (error as NodeJS.ErrnoException | undefined)?.code === "ENOENT";
}

function ownerInfo(content: LockFileContent | null): LockOwnerInfo | undefined {
  if (content === null) return undefined;
  return {
    pid: content.pid,
    hostname: content.hostname,
    owner: content.owner,
    acquiredAt: content.acquiredAt,
  };
}

export class LockFile {
  private readonly dataDir: string;
  private readonly lockPath: string;
  private readonly label: string;
  private readonly labelLower: string;
  private readonly pid: number;
  private readonly hostname: string;
  private readonly isProcessAlive: (pid: number) => boolean;
  private readonly clock: () => number;
  private readonly randomToken: () => string;
  private readonly createConflictError: (message: string, options?: LockConflictOptions) => Error;
  private acquiredToken: string | null = null;

  constructor(lockPath: string, options: LockFileOptions) {
    this.lockPath = lockPath;
    this.dataDir = path.dirname(lockPath);
    this.label = options.label;
    this.labelLower = options.label.toLowerCase();
    const deps = options.deps ?? {};
    this.pid = deps.pid ?? process.pid;
    this.hostname = deps.hostname ?? os.hostname();
    this.isProcessAlive = deps.isProcessAlive ?? defaultIsProcessAlive;
    this.clock = deps.clock ?? Date.now;
    this.randomToken = deps.randomToken ?? randomUUID;
    this.createConflictError = options.createConflictError;
  }

  async acquire(owner: string): Promise<void> {
    try {
      await mkdir(this.dataDir, { recursive: true });
    } catch (error) {
      throw new StorageError(
        `Failed to create dataDir for ${this.labelLower} ${this.dataDir}: ${error instanceof Error ? error.message : String(error)}`,
        { code: "lock_error", cause: error },
      );
    }
    const token = this.randomToken();
    const content: LockFileContent = {
      token,
      pid: this.pid,
      hostname: this.hostname,
      owner,
      acquiredAt: new Date(this.clock()).toISOString(),
    };
    const tempPath = path.join(
      this.dataDir,
      `${path.basename(this.lockPath)}.${this.pid}.${token}.tmp`,
    );
    try {
      await writeFile(tempPath, JSON.stringify(content), { flag: "wx" });
    } catch (error) {
      throw new StorageError(
        `Failed to write ${this.labelLower} temp file: ${error instanceof Error ? error.message : String(error)}`,
        { code: "lock_error", cause: error },
      );
    }

    let mainError: unknown;
    let acquired = false;
    try {
      for (let attempt = 0; attempt < 2; attempt += 1) {
        try {
          await link(tempPath, this.lockPath);
          this.acquiredToken = token;
          acquired = true;
          break;
        } catch (error) {
          if (!isEexist(error)) {
            throw new StorageError(
              `Failed to create ${this.labelLower} ${this.lockPath}: ${error instanceof Error ? error.message : String(error)}`,
              { code: "lock_error", cause: error },
            );
          }
          const staleToken = await this.handleExistingLock();
          if (staleToken === null) continue;
          await this.quarantineAndRemoveLock(staleToken);
        }
      }
      if (!acquired) {
        const existing = await this.readLockContent();
        throw this.createConflictError(
          `${this.label} ${this.lockPath} is held${existing ? ` by ${existing.owner} (pid ${existing.pid}, acquired ${existing.acquiredAt})` : ""}`,
          { owner: ownerInfo(existing) },
        );
      }
    } catch (error) {
      mainError = error;
    }

    let cleanupError: unknown;
    try {
      await unlink(tempPath);
    } catch (error) {
      if (!isEnoent(error) && mainError === undefined && !acquired) {
        cleanupError = new StorageError(
          `Failed to remove ${this.labelLower} temp file ${tempPath}: ${error instanceof Error ? error.message : String(error)}`,
          { code: "lock_error", cause: error },
        );
      }
    }
    if (mainError !== undefined) throw mainError;
    if (cleanupError !== undefined) throw cleanupError;
  }

  /**
   * Returns the stale lock token to remove, or null when the existing lock disappeared/got replaced
   * and the caller should just retry link().
   */
  private async handleExistingLock(): Promise<string | null> {
    const existing = await this.readLockContent();
    if (existing === null) return null;
    if (existing.hostname !== this.hostname) {
      throw this.createConflictError(
        `${this.label} ${this.lockPath} is held by another host ${existing.hostname} (owner ${existing.owner}, pid ${existing.pid}); refusing to steal`,
        { owner: ownerInfo(existing) },
      );
    }
    let alive: boolean;
    try {
      alive = this.isProcessAlive(existing.pid);
    } catch (error) {
      throw this.createConflictError(
        `${this.label} ${this.lockPath} owner pid ${existing.pid} liveness check failed: ${error instanceof Error ? error.message : String(error)}`,
        { owner: ownerInfo(existing), cause: error },
      );
    }
    if (alive) {
      throw this.createConflictError(
        `${this.label} ${this.lockPath} is held by ${existing.owner} (pid ${existing.pid}, acquired ${existing.acquiredAt})`,
        { owner: ownerInfo(existing) },
      );
    }
    return existing.token;
  }

  /**
   * Atomically moves the current lock file aside and only deletes it when its token
   * matches the expected token. If another owner replaced the lock between our read
   * and takeover, the moved lock is restored and "mismatch" is returned.
   */
  private async quarantineAndRemoveLock(
    expectedToken: string,
  ): Promise<"removed" | "missing" | "mismatch"> {
    const quarantinePath = path.join(
      this.dataDir,
      `${path.basename(this.lockPath)}.quarantine.${this.pid}.${this.randomToken()}.tmp`,
    );
    try {
      await rename(this.lockPath, quarantinePath);
    } catch (error) {
      if (isEnoent(error)) return "missing";
      throw new StorageError(
        `Failed to quarantine ${this.labelLower} ${this.lockPath}: ${error instanceof Error ? error.message : String(error)}`,
        { code: "lock_error", cause: error },
      );
    }
    let raw: string;
    try {
      raw = await readFile(quarantinePath, "utf8");
    } catch (error) {
      if (isEnoent(error)) return "missing";
      throw new StorageError(
        `Failed to read quarantined ${this.labelLower} ${quarantinePath}: ${error instanceof Error ? error.message : String(error)}`,
        { code: "lock_error", cause: error },
      );
    }
    const parsed = parseLockContent(raw);
    if (parsed !== null && parsed.token === expectedToken) {
      await this.unlinkQuarantine(quarantinePath);
      return "removed";
    }
    // Another owner replaced the lock between our read and rename: restore it.
    try {
      await link(quarantinePath, this.lockPath);
    } catch (error) {
      if (!isEexist(error)) {
        throw new StorageError(
          `Failed to restore ${this.labelLower} ${this.lockPath}: ${error instanceof Error ? error.message : String(error)}`,
          { code: "lock_error", cause: error },
        );
      }
      // A third contender created a new lock while we held the quarantined one; keep the
      // quarantined file for manual recovery instead of deleting a possibly live lock.
      throw new StorageError(
        `${this.label} recovery conflict at ${this.lockPath}; quarantined lock retained at ${quarantinePath}`,
        { code: "lock_error", cause: error },
      );
    }
    await this.unlinkQuarantine(quarantinePath);
    return "mismatch";
  }

  private async unlinkQuarantine(quarantinePath: string): Promise<void> {
    try {
      await unlink(quarantinePath);
    } catch (error) {
      if (!isEnoent(error)) {
        throw new StorageError(
          `Failed to remove quarantined ${this.labelLower} ${quarantinePath}: ${error instanceof Error ? error.message : String(error)}`,
          { code: "lock_error", cause: error },
        );
      }
    }
  }

  private async readLockContent(): Promise<LockFileContent | null> {
    let raw: string;
    try {
      raw = await readFile(this.lockPath, "utf8");
    } catch (error) {
      if (isEnoent(error)) return null;
      throw new StorageError(
        `Failed to read ${this.labelLower} ${this.lockPath}: ${error instanceof Error ? error.message : String(error)}`,
        { code: "lock_error", cause: error },
      );
    }
    const parsed = parseLockContent(raw);
    if (parsed === null) {
      throw this.createConflictError(
        `${this.label} ${this.lockPath} is unreadable or corrupt; refusing to steal`,
        { retryable: false },
      );
    }
    return parsed;
  }

  async release(): Promise<void> {
    if (this.acquiredToken === null) {
      throw new StorageError(`${this.label} is not held by this instance`, {
        code: "lock_release_failed",
      });
    }
    const token = this.acquiredToken;
    const outcome = await this.quarantineAndRemoveLock(token);
    this.acquiredToken = null;
    if (outcome === "removed") return;
    if (outcome === "missing") {
      throw new StorageError(`${this.label} ${this.lockPath} disappeared before release`, {
        code: "lock_release_failed",
      });
    }
    throw new StorageError(
      `${this.label} ${this.lockPath} token mismatch on release (expected another owner)`,
      { code: "lock_release_failed" },
    );
  }
}
