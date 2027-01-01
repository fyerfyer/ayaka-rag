import { VectorStoreError } from "../../../errors.js";
import { clipText, redactSecrets } from "../../../logging.js";

const TIMEOUT_CODES = new Set([
  "ETIMEDOUT",
  "ESOCKETTIMEDOUT",
  "UND_ERR_CONNECT_TIMEOUT",
  "UND_ERR_HEADERS_TIMEOUT",
  "UND_ERR_BODY_TIMEOUT",
]);

const NETWORK_CODES = new Set([
  "ECONNREFUSED",
  "ECONNRESET",
  "ENOTFOUND",
  "EAI_AGAIN",
  "EPIPE",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "ECONNABORTED",
  "UND_ERR_SOCKET",
  "UND_ERR_CLOSED",
  "UND_ERR_DESTROYED",
  "ERR_SOCKET_CLOSED",
]);

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function formatErrorMessage(error: unknown): string {
  if (error instanceof Error && error.message.length > 0) return error.message;
  if (typeof error === "string") return error;
  if (isRecord(error) && typeof error.message === "string" && error.message.length > 0) {
    return error.message;
  }
  try {
    return JSON.stringify(error) ?? String(error);
  } catch {
    return String(error);
  }
}

function errorChain(error: unknown): unknown[] {
  const chain: unknown[] = [];
  let current: unknown = error;
  for (let depth = 0; depth < 5 && current !== undefined && current !== null; depth += 1) {
    chain.push(current);
    if (!isRecord(current) && !(current instanceof Error)) break;
    const cause = (current as { cause?: unknown }).cause;
    if (cause === current) break;
    current = cause;
  }
  return chain;
}

function readStatus(error: unknown): number | undefined {
  for (const item of errorChain(error)) {
    if (!isRecord(item) && !(item instanceof Error)) continue;
    const record = item as Record<string, unknown>;
    const response = isRecord(record.response) ? record.response : undefined;
    const candidates = [record.status, record.statusCode, response?.status, response?.statusCode];
    for (const candidate of candidates) {
      if (
        typeof candidate === "number" &&
        Number.isInteger(candidate) &&
        candidate >= 100 &&
        candidate <= 599
      ) {
        return candidate;
      }
    }
    const name = typeof record.name === "string" ? record.name.toLowerCase() : "";
    if (name.includes("resourceexhausted") || record.retry_after !== undefined) return 429;
    const message = formatErrorMessage(item);
    const unexpected = /unexpected response:\s*(\d{3})/i.exec(message);
    if (unexpected?.[1]) return Number(unexpected[1]);
  }
  return undefined;
}

function detectTransportFailure(error: unknown): { timedOut: boolean; network: boolean } {
  let timedOut = false;
  let network = false;
  for (const item of errorChain(error)) {
    if (item instanceof TypeError) network = true;
    if (isRecord(item) || item instanceof Error) {
      const record = item as Record<string, unknown>;
      if (typeof record.name === "string" && record.name.toLowerCase().includes("timeout")) {
        timedOut = true;
      }
      if (typeof record.code === "string") {
        if (TIMEOUT_CODES.has(record.code)) timedOut = true;
        if (NETWORK_CODES.has(record.code) || record.code.startsWith("UND_ERR_")) network = true;
      }
      if (record.syscall !== undefined || record.errno !== undefined) network = true;
    }
    const message = formatErrorMessage(item).toLowerCase();
    if (
      message.includes("fetch failed") ||
      message.includes("network") ||
      message.includes("econnrefused") ||
      message.includes("econnreset") ||
      message.includes("enotfound") ||
      message.includes("socket") ||
      message.includes("connection refused") ||
      message.includes("connection closed")
    ) {
      network = true;
    }
    if (message.includes("timed out") || message.includes("timeout")) timedOut = true;
  }
  return { timedOut, network };
}

export function toVectorStoreError(
  operation: string,
  error: unknown,
  collection: string,
  apiKey: string | undefined,
): VectorStoreError {
  const status = readStatus(error);
  const transport = detectTransportFailure(error);
  const retryable =
    status !== undefined
      ? status === 408 || status === 429 || status >= 500
      : transport.timedOut || transport.network;
  const code = retryable ? "unavailable" : "operation_failed";
  const detail = clipText(redactSecrets(formatErrorMessage(error), [apiKey]));
  const statusPart = status !== undefined ? ` with status ${status}` : "";
  return new VectorStoreError(
    `Qdrant ${operation} on collection "${collection}" failed${statusPart}: ${detail}`,
    { code, retryable, status, cause: error },
  );
}
