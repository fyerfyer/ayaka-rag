import { isAbortLike, raceWithAbort } from "../../../abort-signal.js";
import type { ParserSource } from "../../../adapters.js";
import type { ResolvedMineruConfig } from "../../../config/index.js";
import { ParserError } from "../../../errors.js";
import { clipText, errorText } from "../../../logging.js";
import { REQUIRED_OUTPUTS, TERMINAL_STATUSES } from "./constants.js";
import { decodeOutputBytes, decodeUtf8, type OutputData } from "./outputs.js";
import {
  abortedParserError,
  describeTaskFailure,
  isRecord,
  parseCompleteFileId,
  parseTaskCreated,
  parseTaskPoll,
  parseUploadInfo,
  type UploadInfo,
} from "./protocol.js";
import type { MineruTransport } from "./transport.js";

export interface RemoteResult {
  outputs: Map<string, OutputData>;
  taskId: string;
  rawStatus: string;
  parserVersion: string;
}

export interface MineruRemoteOptions {
  config: ResolvedMineruConfig;
  transport: MineruTransport;
  sleep: (ms: number, signal?: AbortSignal) => Promise<void>;
}

export async function runRemote(
  options: MineruRemoteOptions,
  source: ParserSource,
  signal: AbortSignal | undefined,
): Promise<RemoteResult> {
  const { config, transport } = options;
  const baseUrl = config.baseUrl.replace(/\/+$/, "");

  const upload = await transport.requestJson<UploadInfo>(
    "POST",
    `${baseUrl}/v1/uploads`,
    "/v1/uploads",
    signal,
    {
      filename: source.filename,
      bytes: source.bytes.length,
      mime_type: source.mimeType ?? "application/octet-stream",
    },
    (raw, attempt) => parseUploadInfo(raw, attempt),
  );

  let uploadTarget: URL;
  try {
    uploadTarget = new URL(upload.uploadUrl, `${baseUrl}/`);
  } catch (error) {
    throw new ParserError(`MinerU upload_url is invalid: ${clipText(upload.uploadUrl)}`, {
      code: "invalid_output",
      retryable: false,
      cause: error,
    });
  }
  await transport.requestNoContent(
    "PUT",
    uploadTarget.toString(),
    uploadTarget.pathname,
    signal,
    upload.uploadHeaders,
    source.bytes,
  );

  const completePath = `/v1/uploads/${encodeURIComponent(upload.id)}/complete`;
  const fileId = await transport.requestJson<string>(
    "POST",
    `${baseUrl}${completePath}`,
    completePath,
    signal,
    {},
    (raw, attempt) => parseCompleteFileId(raw, completePath, attempt),
  );

  const taskInfo = await transport.requestJson<{ taskId: string; status: string }>(
    "POST",
    `${baseUrl}/v1/tasks`,
    "/v1/tasks",
    signal,
    {
      files: [
        {
          source: { type: "file_id", file_id: fileId },
          ...(config.pageRange.length > 0 ? { page_range: config.pageRange } : {}),
        },
      ],
      tier: config.tier,
      ocr_mode: config.ocrMode,
      output_formats: [...config.outputFormats],
    },
    (raw, attempt) => parseTaskCreated(raw, attempt),
  );

  const terminal = await pollTask(options, taskInfo.taskId, signal, baseUrl);
  const pollPath = `/v1/tasks/${encodeURIComponent(taskInfo.taskId)}`;
  const rawStatus = terminal.status;
  if (rawStatus === "failed" || rawStatus === "canceled" || rawStatus === "cancelled") {
    throw new ParserError(
      `MinerU task ${taskInfo.taskId} ${rawStatus} (GET ${pollPath}): ${clipText(describeTaskFailure(terminal.raw))}`,
      { code: "task_failed", retryable: false },
    );
  }

  const files = terminal.raw.files;
  if (!Array.isArray(files) || files.length === 0) {
    throw new ParserError(`MinerU GET ${pollPath} returned invalid output: missing files array`, {
      code: "invalid_output",
      retryable: false,
    });
  }
  const firstFile = files[0];
  if (!isRecord(firstFile)) {
    throw new ParserError(
      `MinerU GET ${pollPath} returned invalid output: files[0] must be an object`,
      { code: "invalid_output", retryable: false },
    );
  }

  const parseInfo = isRecord(firstFile.parse) ? firstFile.parse : {};
  const rawParserVersion = parseInfo.parser_version;
  const parserVersion =
    typeof rawParserVersion === "string" && rawParserVersion.length > 0
      ? rawParserVersion
      : config.version;

  const outputFiles = isRecord(firstFile.output_files) ? firstFile.output_files : {};
  const inlineContent = isRecord(firstFile.content) ? firstFile.content : {};
  const outputs = new Map<string, OutputData>();
  for (const outputName of REQUIRED_OUTPUTS) {
    const outputEntry = outputFiles[outputName];
    const contentFileId =
      isRecord(outputEntry) &&
      typeof outputEntry.file_id === "string" &&
      outputEntry.file_id.length > 0
        ? outputEntry.file_id
        : null;
    if (contentFileId !== null) {
      const contentPath = `/v1/files/${encodeURIComponent(contentFileId)}/content`;
      const rawBytes = await transport.requestBytes(
        `${baseUrl}${contentPath}`,
        contentPath,
        signal,
      );
      const decoded = decodeOutputBytes(rawBytes, outputName, contentPath);
      outputs.set(outputName, { bytes: decoded, text: decodeUtf8(decoded) });
      continue;
    }
    const inlineValue = inlineContent[outputName];
    if (typeof inlineValue === "string") {
      const bytes = new Uint8Array(Buffer.from(inlineValue, "utf8"));
      outputs.set(outputName, { bytes, text: inlineValue });
    } else if (inlineValue !== undefined) {
      throw new ParserError(
        `MinerU GET ${pollPath} returned invalid output: content.${outputName} must be a string`,
        { code: "invalid_output", retryable: false },
      );
    }
  }

  return {
    outputs,
    taskId: taskInfo.taskId,
    rawStatus,
    parserVersion,
  };
}

async function pollTask(
  options: MineruRemoteOptions,
  taskId: string,
  signal: AbortSignal | undefined,
  baseUrl: string,
): Promise<{ status: string; raw: Record<string, unknown> }> {
  const { config, transport, sleep } = options;
  const taskPath = `/v1/tasks/${encodeURIComponent(taskId)}`;
  const startedAt = Date.now();
  let virtualElapsed = 0;
  let lastStatus = "unknown";
  let firstPoll = true;

  while (true) {
    if (signal?.aborted) throw abortedParserError("MinerU task polling aborted", signal);
    if (!firstPoll) {
      const elapsed = Math.max(Date.now() - startedAt, virtualElapsed);
      if (elapsed >= config.timeoutMs) {
        throw new ParserError(
          `MinerU task ${taskId} polling timed out after ${config.timeoutMs}ms (last status: ${lastStatus})`,
          { code: "timeout", retryable: true },
        );
      }
    }
    firstPoll = false;

    const poll = await transport.requestJson<{ status: string; raw: Record<string, unknown> }>(
      "GET",
      `${baseUrl}${taskPath}`,
      taskPath,
      signal,
      undefined,
      (raw, attempt) => parseTaskPoll(raw, taskPath, attempt),
    );
    lastStatus = poll.status;
    if (TERMINAL_STATUSES.has(poll.status)) {
      return { status: poll.status, raw: poll.raw };
    }

    const elapsed = Math.max(Date.now() - startedAt, virtualElapsed);
    if (elapsed >= config.timeoutMs) {
      throw new ParserError(
        `MinerU task ${taskId} polling timed out after ${config.timeoutMs}ms (last status: ${lastStatus})`,
        { code: "timeout", retryable: true },
      );
    }
    const remaining = config.timeoutMs - elapsed;
    const waitMs = Math.max(0, Math.min(config.pollIntervalMs, remaining));
    try {
      const sleepPromise = sleep(waitMs, signal);
      if (signal) {
        await raceWithAbort(sleepPromise, signal);
      } else {
        await sleepPromise;
      }
    } catch (error) {
      if (signal?.aborted) {
        throw abortedParserError("MinerU task polling aborted", signal, error);
      }
      if (isAbortLike(error)) {
        throw new ParserError(`MinerU task polling aborted: ${clipText(errorText(error))}`, {
          code: "aborted",
          retryable: false,
          cause: error,
        });
      }
      throw new ParserError(`MinerU task polling sleep failed: ${clipText(errorText(error))}`, {
        code: "parse_failed",
        retryable: false,
        cause: error,
      });
    }
    if (waitMs > 0) virtualElapsed += waitMs;
  }
}
