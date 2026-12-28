import { createHash } from "node:crypto";
import path from "node:path";
import type {
  ParseContext,
  ParseResult,
  Parser,
  ParserSource,
  SourceRef,
} from "../../src/ingestion/parsers/types.js";
import { NORMALIZER_VERSION } from "../../src/models.js";

export interface FakeParserCall {
  source: ParserSource;
  context?: ParseContext;
}

export interface FakeParserOptions {
  name?: string;
  result?:
    | ParseResult
    | ((source: ParserSource, context?: ParseContext) => ParseResult | Promise<ParseResult>);
  fingerprint?: string | ((source: ParserSource) => string | Promise<string>);
  supportedExtensions?: string[];
  supports?: (source: SourceRef) => boolean;
  parseError?: Error | null;
  fingerprintError?: Error | null;
  delayMs?: number;
  normalizerVersion?: string;
}

function defaultResult(source: ParserSource, name: string, normalizerVersion: string): ParseResult {
  return {
    title: source.filename,
    pages: [{ documentId: source.documentId, pageIndex: 1, width: null, height: null }],
    blocks: [],
    tables: [],
    cells: [],
    imageAssets: [],
    parserVersion: `${name}-1`,
    parserFingerprint: "fake-parser-fingerprint",
    normalizerVersion,
  };
}

export class FakeParser implements Parser {
  readonly name: string;
  readonly normalizerVersion: string | undefined;
  result:
    | ParseResult
    | ((source: ParserSource, context?: ParseContext) => ParseResult | Promise<ParseResult>)
    | undefined;
  fingerprintValue: string | ((source: ParserSource) => string | Promise<string>);
  private readonly defaultFingerprint: boolean;
  supportedExtensions: string[] | undefined;
  supportsFn: ((source: SourceRef) => boolean) | undefined;
  parseError: Error | null;
  fingerprintError: Error | null;
  delayMs: number;

  readonly parseCalls: FakeParserCall[] = [];
  readonly fingerprintCalls: ParserSource[] = [];
  closeCalls = 0;
  activeParses = 0;
  maxConcurrentParses = 0;

  constructor(options: FakeParserOptions = {}) {
    this.name = options.name ?? "fake-parser";
    this.normalizerVersion = options.normalizerVersion;
    this.result = options.result;
    this.defaultFingerprint = options.fingerprint === undefined;
    this.fingerprintValue = options.fingerprint ?? "fake-parser-fingerprint";
    this.supportedExtensions = options.supportedExtensions;
    this.supportsFn = options.supports;
    this.parseError = options.parseError ?? null;
    this.fingerprintError = options.fingerprintError ?? null;
    this.delayMs = options.delayMs ?? 0;
  }

  supports(source: SourceRef): boolean {
    if (this.supportsFn !== undefined) return this.supportsFn(source);
    if (this.supportedExtensions === undefined) return true;
    const extension = path.extname(source.filename || source.path).toLowerCase();
    return this.supportedExtensions.map((item) => item.toLowerCase()).includes(extension);
  }

  async fingerprint(source: ParserSource): Promise<string> {
    this.fingerprintCalls.push(source);
    if (this.fingerprintError !== null) throw this.fingerprintError;
    if (typeof this.fingerprintValue === "function") {
      return await this.fingerprintValue(source);
    }
    if (this.defaultFingerprint) {
      const digest = createHash("sha256").update(source.sourceHash).digest("hex");
      return `fake-${digest.slice(0, 16)}`;
    }
    return this.fingerprintValue;
  }

  async parse(source: ParserSource, context?: ParseContext): Promise<ParseResult> {
    this.parseCalls.push({ source, ...(context === undefined ? {} : { context }) });
    this.activeParses += 1;
    if (this.activeParses > this.maxConcurrentParses) {
      this.maxConcurrentParses = this.activeParses;
    }
    try {
      if (this.delayMs > 0) {
        await new Promise<void>((resolve) => {
          setTimeout(resolve, this.delayMs);
        });
      }
      if (this.parseError !== null) throw this.parseError;
      if (typeof this.result === "function") {
        return await this.result(source, context);
      }
      if (this.result !== undefined) return this.result;
      return defaultResult(source, this.name, this.normalizerVersion ?? NORMALIZER_VERSION);
    } finally {
      this.activeParses -= 1;
    }
  }

  async close(): Promise<void> {
    this.closeCalls += 1;
  }
}
