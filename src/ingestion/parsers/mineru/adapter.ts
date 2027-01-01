import path from "node:path";
import type {
  ParseContext,
  ParseResult,
  Parser,
  ParserSource,
  SourceRef,
} from "../../../adapters.js";
import type { ResolvedMineruConfig } from "../../../config/index.js";
import { stableHash } from "../../../domain/ids.js";
import { NORMALIZER_VERSION } from "../../../domain/versions.js";
import { InvalidArgumentError, ParserError } from "../../../errors.js";
import { clipText } from "../../../logging.js";
import {
  extensionOf,
  normalizeMimeType,
  SUPPORTED_EXTENSIONS,
  SUPPORTED_MIME_TYPES,
} from "../../../media-types.js";
import { type NormalizedDocument, normalizeParsed } from "../../normalizer/index.js";
import { type CacheMetadata, readCache, writeCache } from "./cache.js";
import { DEFAULT_MAX_TIMEOUT_MS, DEFAULT_MIN_TIMEOUT_MS } from "./constants.js";
import { type OutputData, type ParsedOutputs, parseOutputs } from "./outputs.js";
import { abortableSleep, abortedParserError } from "./protocol.js";
import { runRemote } from "./remote.js";
import { MineruTransport } from "./transport.js";

export interface MinerUAdapterOptions {
  fetchImpl?: typeof fetch;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  genericTitlePrefixes?: readonly string[];
  retry?: { minTimeout?: number; maxTimeout?: number };
}

interface SelectedPayload {
  outputs: Map<string, OutputData>;
  metadata: CacheMetadata;
  parsed: ParsedOutputs;
  cacheHit: boolean;
}

export class MinerUAdapter implements Parser {
  readonly name = "mineru";
  readonly normalizerVersion = NORMALIZER_VERSION;
  private readonly config: ResolvedMineruConfig;
  private readonly sleep: (ms: number, signal?: AbortSignal) => Promise<void>;
  private readonly genericTitlePrefixes: readonly string[];
  private readonly transport: MineruTransport;

  constructor(config: ResolvedMineruConfig, options: MinerUAdapterOptions = {}) {
    this.config = config;
    this.sleep = options.sleep ?? abortableSleep;
    this.genericTitlePrefixes = options.genericTitlePrefixes ?? [];
    this.transport = new MineruTransport({
      config,
      fetchImpl: options.fetchImpl ?? fetch,
      minTimeout: options.retry?.minTimeout ?? DEFAULT_MIN_TIMEOUT_MS,
      maxTimeout: options.retry?.maxTimeout ?? DEFAULT_MAX_TIMEOUT_MS,
    });
  }

  supports(source: SourceRef): boolean {
    const extension = extensionOf(source.filename) ?? extensionOf(source.path);
    if (extension !== undefined && SUPPORTED_EXTENSIONS.has(extension)) return true;
    const mimeType = normalizeMimeType(source.mimeType);
    return mimeType !== undefined && SUPPORTED_MIME_TYPES.has(mimeType);
  }

  async fingerprint(source: ParserSource): Promise<string> {
    void source;
    const outputFormats = [...this.config.outputFormats].sort().join(",");
    return stableHash(
      "mineru",
      this.config.tier,
      this.config.ocrMode,
      this.config.pageRange,
      outputFormats,
      this.config.version,
    );
  }

  async parse(source: ParserSource, ctx: ParseContext = {}): Promise<ParseResult> {
    const signal = ctx.signal;
    if (signal?.aborted) throw abortedParserError("MinerU parse aborted", signal);
    const fingerprint = await this.fingerprint(source);
    const cacheRoot = ctx.cacheDir
      ? path.join(ctx.cacheDir, source.sourceHash.slice(0, 2), source.sourceHash, fingerprint)
      : null;

    let selected: SelectedPayload | null = null;
    if (cacheRoot) {
      const cached = readCache(cacheRoot, source, fingerprint);
      if (cached) {
        const parsed = parseOutputs(cached.outputs);
        if (parsed.ok) {
          selected = {
            outputs: cached.outputs,
            metadata: cached.metadata,
            parsed: { primary: parsed.primary, auxiliary: parsed.auxiliary },
            cacheHit: true,
          };
        }
      }
    }

    if (!selected) {
      if (signal?.aborted) throw abortedParserError("MinerU parse aborted", signal);
      const remote = await runRemote(
        { config: this.config, transport: this.transport, sleep: this.sleep },
        source,
        signal,
      );
      const parsed = parseOutputs(remote.outputs);
      if (!parsed.ok) {
        throw new ParserError(`MinerU output is invalid: ${clipText(parsed.detail)}`, {
          code: "invalid_output",
          retryable: false,
        });
      }
      selected = {
        outputs: remote.outputs,
        metadata: {
          taskId: remote.taskId,
          rawStatus: remote.rawStatus,
          parserVersion: remote.parserVersion,
        },
        parsed: { primary: parsed.primary, auxiliary: parsed.auxiliary },
        cacheHit: false,
      };
      if (cacheRoot) {
        writeCache(cacheRoot, source, fingerprint, selected.outputs, selected.metadata);
      }
    }

    let normalized: NormalizedDocument;
    try {
      normalized = normalizeParsed({
        payload: selected.parsed.primary,
        auxiliaryPayload: selected.parsed.auxiliary,
        documentId: source.documentId,
        sourcePath: source.path,
        sourceHash: source.sourceHash,
        filename: source.filename,
        parserVersion: selected.metadata.parserVersion,
        genericTitlePrefixes: this.genericTitlePrefixes,
      });
    } catch (error) {
      if (error instanceof InvalidArgumentError) {
        throw new ParserError(`MinerU output could not be normalized: ${clipText(error.message)}`, {
          code: "invalid_output",
          retryable: false,
          cause: error,
        });
      }
      throw error;
    }

    return {
      title: normalized.title,
      pages: normalized.pages,
      blocks: normalized.blocks,
      tables: normalized.tables,
      cells: normalized.cells,
      imageAssets: normalized.imageAssets,
      parserVersion: selected.metadata.parserVersion,
      parserFingerprint: fingerprint,
      normalizerVersion: NORMALIZER_VERSION,
      cacheHit: selected.cacheHit,
      metadata: {
        taskId: selected.metadata.taskId,
        rawStatus: selected.metadata.rawStatus,
      },
    };
  }

  async close(): Promise<void> {
    return Promise.resolve();
  }
}
