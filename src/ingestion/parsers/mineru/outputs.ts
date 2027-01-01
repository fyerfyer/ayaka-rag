import { gunzipSync } from "node:zlib";
import { ParserError } from "../../../errors.js";
import { clipText, errorText } from "../../../logging.js";
import { MAX_DETAIL_CHARS } from "./constants.js";
import { isRecord } from "./protocol.js";

export interface OutputData {
  bytes: Uint8Array;
  text: string;
}

export interface ParsedOutputs {
  primary: Record<string, unknown>;
  auxiliary: Record<string, unknown> | null;
}

type ParseOutputsResult = ({ ok: true } & ParsedOutputs) | { ok: false; detail: string };

export function decodeUtf8(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString("utf8");
}

function looksLikeJsonBytes(bytes: Uint8Array): boolean {
  for (const byte of bytes) {
    if (byte === 0x20 || byte === 0x09 || byte === 0x0a || byte === 0x0d) continue;
    return byte === 0x7b || byte === 0x5b;
  }
  return false;
}

export function decodeOutputBytes(
  rawBytes: Uint8Array,
  outputName: string,
  displayPath: string,
): Uint8Array {
  const isGzip = rawBytes.length >= 2 && rawBytes[0] === 0x1f && rawBytes[1] === 0x8b;
  if (isGzip && !looksLikeJsonBytes(rawBytes)) {
    try {
      return new Uint8Array(gunzipSync(Buffer.from(rawBytes)));
    } catch (error) {
      throw new ParserError(
        `MinerU GET ${displayPath} returned invalid gzip content for ${outputName}: ${clipText(errorText(error), MAX_DETAIL_CHARS)}`,
        { code: "invalid_output", retryable: false, cause: error },
      );
    }
  }
  return rawBytes;
}

function readOutputPayload(
  output: OutputData | undefined,
  name: string,
): { payload: Record<string, unknown> | null; reason: string } {
  if (!output) return { payload: null, reason: `${name} missing` };
  let parsed: unknown;
  try {
    parsed = JSON.parse(output.text);
  } catch (error) {
    return {
      payload: null,
      reason: `${name} is not valid JSON (${clipText(errorText(error), MAX_DETAIL_CHARS)})`,
    };
  }
  if (!isRecord(parsed)) return { payload: null, reason: `${name} is not an object` };
  if (!Array.isArray(parsed.pages) || parsed.pages.length === 0) {
    return { payload: null, reason: `${name} has no pages` };
  }
  return { payload: parsed, reason: "" };
}

export function parseOutputs(outputs: Map<string, OutputData>): ParseOutputsResult {
  const structured = readOutputPayload(outputs.get("structured_content"), "structured_content");
  const middle = readOutputPayload(outputs.get("middle_json"), "middle_json");
  if (structured.payload) {
    return { ok: true, primary: structured.payload, auxiliary: middle.payload ?? null };
  }
  if (middle.payload) {
    return { ok: true, primary: middle.payload, auxiliary: null };
  }
  return {
    ok: false,
    detail: `no valid MinerU payload (${structured.reason}; ${middle.reason})`,
  };
}
