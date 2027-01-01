export function clipText(value: string, maxLength = 500): string {
  if (value.length <= maxLength) return value;
  if (maxLength <= 3) return value.slice(0, Math.max(0, maxLength));
  return `${value.slice(0, maxLength - 3)}...`;
}

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function errorText(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (typeof error === "string") return error;
  return "unknown error";
}

export function sanitizeErrorMessage(error: unknown, maxLength = 500): string {
  const raw = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
  return clipText(raw.replace(/\s+/g, " ").trim(), maxLength);
}

export function redactSecrets(text: string, secrets: readonly (string | undefined)[]): string {
  let redacted = text;
  for (const secret of secrets) {
    if (!secret) continue;
    redacted = redacted.split(secret).join("[REDACTED]");
  }
  return redacted;
}

export function redactionSecrets(apiKey: string | undefined, endpoint: string): readonly string[] {
  const secrets = new Set<string>();
  if (apiKey) secrets.add(apiKey);
  if (endpoint) {
    secrets.add(endpoint);
    try {
      const url = new URL(endpoint);
      if (url.username) secrets.add(url.username);
      if (url.password) secrets.add(url.password);
      if (url.search) {
        secrets.add(url.search);
        for (const value of url.searchParams.values()) {
          if (value) secrets.add(value);
        }
      }
    } catch {
      // Non-URL strings are only redacted as a whole via the endpoint entry.
    }
  }
  return [...secrets];
}

export interface LogEntry {
  level: "warn" | "error";
  scope: string;
  message: string;
  error?: unknown;
}

export type LogSink = (entry: LogEntry) => void;

export function writeDefaultLog(entry: LogEntry): void {
  const message = clipText(entry.message.replace(/\s+/g, " ").trim(), 500);
  process.stderr.write(`[ayaka-rag ${entry.scope}] ${message}\n`);
}

export function notifyErrorSafely(
  handler: (error: Error) => void,
  error: Error,
  log: LogSink = writeDefaultLog,
): void {
  try {
    handler(error);
  } catch (handlerError) {
    const normalized =
      handlerError instanceof Error ? handlerError : new Error(String(handlerError));
    const entries: LogEntry[] = [
      { level: "error", scope: "queue", message: sanitizeErrorMessage(error), error },
      {
        level: "error",
        scope: "queue",
        message: sanitizeErrorMessage(normalized),
        error: normalized,
      },
    ];
    for (const entry of entries) {
      try {
        log(entry);
      } catch {
        // A faulty log sink must not break worker loops or timers.
      }
    }
  }
}
