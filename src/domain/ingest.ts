import type { IngestErrorInfo, IngestStage } from "../contracts/jobs.js";

export type IngestEvent =
  | { type: "discover"; total: number }
  | { type: "file"; path: string; status: "started"; stage: IngestStage }
  | { type: "progress"; path: string; stage: IngestStage; completed: number; total: number }
  | {
      type: "file";
      path: string;
      status: "done" | "skipped" | "failed";
      documentId?: string;
      error?: IngestErrorInfo;
    };

export interface AddDocumentsOptions {
  force?: boolean;
  progress?: (event: IngestEvent) => void;
  signal?: AbortSignal;
}
