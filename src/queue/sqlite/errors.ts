import { AyakaRagError, JobError } from "../../errors.js";
import { errorMessage } from "../../logging.js";

export function toWaitError(error: unknown): Error {
  if (error instanceof AyakaRagError) return error;
  return new JobError(`Queue wait failed: ${errorMessage(error)}`, {
    code: "queue_error",
    cause: error,
  });
}
