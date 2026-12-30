export const RETRIES = 4;
export const DEFAULT_MIN_TIMEOUT_MS = 1_000;
export const DEFAULT_MAX_TIMEOUT_MS = 8_000;
export const MAX_DETAIL_CHARS = 500;

export const REQUIRED_OUTPUTS = ["structured_content", "middle_json"] as const;
export const TERMINAL_STATUSES = new Set([
  "completed",
  "partial",
  "failed",
  "canceled",
  "cancelled",
]);
