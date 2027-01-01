import type { Db } from "../../storage/sqlite.js";
import { prepareCached } from "../../storage/statement-cache.js";
import { parseIngestJobData } from "../job-data.js";
import type { IngestEngineLike } from "../worker-core.js";

export function listReferencedStagedReadPaths(db: Db): Set<string> {
  // Completed jobs have already attempted staged cleanup; excluding them lets the
  // sweep recover leftovers from a failed cleanup without waiting for retention prune.
  // Failed/cancelled rows remain referenced until pruned so retry() can still read them.
  const rows = prepareCached(
    db,
    "SELECT data_json FROM ingest_jobs WHERE state != 'completed'",
  ).all() as Array<{
    data_json: string;
  }>;
  const referenced = new Set<string>();
  for (const row of rows) {
    let raw: unknown;
    try {
      raw = JSON.parse(row.data_json);
    } catch {
      // Corrupt legacy job rows cannot be executed or retried; ignore them when building the reference set.
      continue;
    }
    const parsed = parseIngestJobData(raw);
    if (!parsed.success) continue;
    for (const entry of parsed.data.entries) {
      if (entry.staged) referenced.add(entry.readPath);
    }
  }
  return referenced;
}

export function sweepOrphanedStagedInputs(db: Db, engine: IngestEngineLike): void {
  if (engine.cleanupOrphanedStagedInputs === undefined) return;
  engine.cleanupOrphanedStagedInputs(listReferencedStagedReadPaths(db));
}
