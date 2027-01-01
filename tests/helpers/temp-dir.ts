import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

export function createTempDirHarness(prefix: string) {
  let workDir = "";
  return {
    setup() {
      workDir = mkdtempSync(path.join(tmpdir(), prefix));
      return { workDir };
    },
    cleanup(): void {
      rmSync(workDir, { recursive: true, force: true });
    },
  };
}
