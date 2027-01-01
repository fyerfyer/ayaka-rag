import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { gzipSync } from "node:zlib";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ParserSource } from "../../src/adapters.js";
import type { ResolvedMineruConfig } from "../../src/config/index.js";
import { sha256Hex, stableHash } from "../../src/domain/ids.js";
import { NORMALIZER_VERSION } from "../../src/domain/versions.js";
import { ParserError } from "../../src/errors.js";
import {
  MinerUAdapter,
  type MinerUAdapterOptions,
} from "../../src/ingestion/parsers/mineru/index.js";
import { createFakeMineru, type FakeMineruOptions } from "../fakes/fake-mineru.js";

const structuredContent = JSON.parse(
  readFileSync(new URL("../fixtures/mineru-structured-content.json", import.meta.url), "utf8"),
) as Record<string, unknown>;

const middlePayload: Record<string, unknown> = {
  schema: "docvortex.middle",
  schema_version: "2.0",
  pages: [
    {
      page_idx: 0,
      blocks: [
        {
          type: "table",
          html: "<table><tr><th>Metric</th></tr><tr><td>Revenue</td></tr></table>",
        },
      ],
    },
  ],
};

function mineruConfig(overrides: Partial<ResolvedMineruConfig> = {}): ResolvedMineruConfig {
  return {
    baseUrl: "http://mineru.test",
    tier: "standard",
    ocrMode: "auto",
    pageRange: "",
    outputFormats: ["markdown", "structured_content", "middle_json"],
    pollIntervalMs: 1,
    timeoutMs: 1_000,
    requestTimeoutMs: 1_000,
    version: "auto",
    ...overrides,
  };
}

function makeSource(overrides: Partial<ParserSource> = {}): ParserSource {
  return {
    path: "/tmp/sample.pdf",
    filename: "sample.pdf",
    mimeType: "application/pdf",
    documentId: "doc-0123456789abcdef",
    sourceHash: "a".repeat(64),
    bytes: new TextEncoder().encode("%PDF-1.4 sample"),
    ...overrides,
  };
}

function outputOptions(overrides: Partial<FakeMineruOptions> = {}): FakeMineruOptions {
  return {
    parserVersion: "4.0.12",
    outputFiles: {
      structured_content: { file_id: "file-sc" },
      middle_json: { file_id: "file-middle" },
    },
    contentById: {
      "file-sc": JSON.stringify(structuredContent),
      "file-middle": JSON.stringify(middlePayload),
    },
    ...overrides,
  };
}

function fastRetry() {
  return { minTimeout: 0, maxTimeout: 0 };
}

function createAdapter(
  fakeOptions: FakeMineruOptions = outputOptions(),
  configOverrides: Partial<ResolvedMineruConfig> = {},
  adapterOptions: Partial<MinerUAdapterOptions> = {},
): { fake: ReturnType<typeof createFakeMineru>; adapter: MinerUAdapter } {
  const fake = createFakeMineru(fakeOptions);
  const adapter = new MinerUAdapter(mineruConfig(configOverrides), {
    fetchImpl: fake.fetchImpl,
    sleep: async () => {},
    retry: fastRetry(),
    ...adapterOptions,
  });
  return { fake, adapter };
}

async function captureParserError(action: () => Promise<unknown>): Promise<ParserError> {
  try {
    await action();
  } catch (error) {
    expect(error).toBeInstanceOf(ParserError);
    return error as ParserError;
  }
  throw new Error("expected action to reject");
}

const tempDirs: string[] = [];

function makeCacheDir(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), "ayaka-mineru-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("MinerUAdapter", () => {
  it("supports document extensions case-insensitively and matching MIME types", () => {
    const adapter = new MinerUAdapter(mineruConfig());
    const supported = [
      { filename: "paper.PDF", path: "/tmp/paper.PDF" },
      { filename: "brief.Docx", path: "/tmp/brief.Docx" },
      { filename: "slide.pptx", path: "/tmp/slide.pptx" },
      { filename: "scan.JPG", path: "/tmp/scan.JPG" },
      { filename: "grid.xlsx", path: "/tmp/grid.xlsx" },
      { filename: "page.htm", path: "/tmp/page.htm" },
      { filename: "rows.csv", path: "/tmp/rows.csv" },
      { filename: "scan.bmp", path: "/tmp/scan.bmp" },
      { filename: "upload", path: "/tmp/upload", mimeType: "application/pdf" },
      { filename: "upload.bin", path: "/tmp/upload.bin", mimeType: "text/html; charset=utf-8" },
      { filename: "legacy.bin", path: "/tmp/legacy.bin", mimeType: "image/x-ms-bmp" },
      { filename: "alias-csv", path: "/tmp/alias-csv", mimeType: "application/csv" },
      { filename: "alias-rtf", path: "/tmp/alias-rtf", mimeType: "text/rtf" },
      { filename: "alias-mhtml", path: "/tmp/alias-mhtml", mimeType: "message/rfc822" },
      { filename: "alias-mht", path: "/tmp/alias-mht", mimeType: "application/x-mimearchive" },
    ];
    for (const source of supported) {
      expect(adapter.supports(source), source.filename).toBe(true);
    }
    const unsupported = [
      { filename: "notes.txt", path: "/tmp/notes.txt" },
      { filename: "archive.exe", path: "/tmp/archive.exe" },
      { filename: "image.gif", path: "/tmp/image.gif" },
      { filename: "noext", path: "/tmp/noext" },
      { filename: "noext.txt", path: "/tmp/noext.txt", mimeType: "text/plain" },
    ];
    for (const source of unsupported) {
      expect(adapter.supports(source), source.filename).toBe(false);
    }
  });

  it("computes a deterministic fingerprint independent of output format order", async () => {
    const source = makeSource();
    const adapter = new MinerUAdapter(
      mineruConfig({ outputFormats: ["markdown", "structured_content", "middle_json"] }),
    );
    const reordered = new MinerUAdapter(
      mineruConfig({ outputFormats: ["middle_json", "markdown", "structured_content"] }),
    );
    const fingerprint = await adapter.fingerprint(source);
    expect(fingerprint).toMatch(/^[0-9a-f]{16}$/);
    expect(fingerprint).toBe(await adapter.fingerprint(source));
    expect(fingerprint).toBe(await reordered.fingerprint(source));
    expect(fingerprint).toBe(
      stableHash(
        "mineru",
        "standard",
        "auto",
        "",
        "markdown,middle_json,structured_content",
        "auto",
      ),
    );

    for (const override of [
      { tier: "advanced" as const },
      { ocrMode: "ocr" as const },
      { pageRange: "1-2" },
      { version: "4.0.12" },
    ]) {
      const other = new MinerUAdapter(mineruConfig(override));
      expect(await other.fingerprint(source), JSON.stringify(override)).not.toBe(fingerprint);
    }
    await expect(adapter.close()).resolves.toBeUndefined();
  });

  it("runs upload, complete, task, poll and file download flow and normalizes outputs", async () => {
    const { fake, adapter } = createAdapter();
    const source = makeSource();
    const result = await adapter.parse(source);

    expect(result.title).toBe("Quarterly Review");
    expect(result.parserVersion).toBe("4.0.12");
    expect(result.parserFingerprint).toBe(await adapter.fingerprint(source));
    expect(result.normalizerVersion).toBe(NORMALIZER_VERSION);
    expect(result.cacheHit).toBe(false);
    expect(result.metadata).toEqual({ taskId: "task-1", rawStatus: "completed" });
    expect(result.pages).toHaveLength(2);
    expect(result.blocks.length).toBeGreaterThan(0);
    expect(result.tables[0]?.html).toContain("<table>");

    expect(fake.requests.map((request) => `${request.method} ${request.path}`)).toEqual([
      "POST /v1/uploads",
      "PUT /upload/upload-1",
      "POST /v1/uploads/upload-1/complete",
      "POST /v1/tasks",
      "GET /v1/tasks/task-1",
      "GET /v1/files/file-sc/content",
      "GET /v1/files/file-middle/content",
    ]);
    const uploadRequest = fake.requests[0];
    expect(uploadRequest?.jsonBody).toEqual({
      filename: "sample.pdf",
      bytes: source.bytes.length,
      mime_type: "application/pdf",
    });
    const putRequest = fake.requests[1];
    expect(putRequest?.url).toBe("http://mineru.test/upload/upload-1");
    expect(putRequest?.headers["x-upload-token"]).toBe("upload-token");
    expect(Array.from(putRequest?.bodyBytes ?? [])).toEqual(Array.from(source.bytes));
    expect(fake.requests[2]?.jsonBody).toEqual({});
    expect(fake.requests[3]?.jsonBody).toEqual({
      files: [{ source: { type: "file_id", file_id: "file-1" } }],
      tier: "standard",
      ocr_mode: "auto",
      output_formats: ["markdown", "structured_content", "middle_json"],
    });
    expect(fake.requests[3]?.headers["content-type"]).toBe("application/json");
  });

  it("forwards pageRange, tier and ocrMode to task creation", async () => {
    const { fake, adapter } = createAdapter(outputOptions(), {
      pageRange: "1-3",
      tier: "advanced",
      ocrMode: "ocr",
    });
    await adapter.parse(makeSource());
    const taskRequest = fake.requests.find(
      (request) => request.method === "POST" && request.path === "/v1/tasks",
    );
    expect(taskRequest?.jsonBody).toMatchObject({
      files: [
        {
          source: { type: "file_id", file_id: "file-1" },
          page_range: "1-3",
        },
      ],
      tier: "advanced",
      ocr_mode: "ocr",
    });
  });

  it("accepts partial task status and returns metadata rawStatus", async () => {
    const { fake, adapter } = createAdapter({
      polls: [
        { task_id: "task-1", status: "processing" },
        {
          task_id: "task-1",
          status: "partial",
          files: [
            {
              parse: { parser_version: "4.0.12" },
              output_files: { structured_content: { file_id: "file-sc" } },
            },
          ],
        },
      ],
      contentById: { "file-sc": JSON.stringify(structuredContent) },
    });
    const result = await adapter.parse(makeSource());
    expect(result.metadata).toEqual({ taskId: "task-1", rawStatus: "partial" });
    expect(result.parserVersion).toBe("4.0.12");
    expect(result.pages).toHaveLength(2);
    expect(fake.pollCount()).toBe(2);
  });

  it("decodes gzip content and accepts inline content without fetching it", async () => {
    const gzipped = gzipSync(Buffer.from(JSON.stringify(structuredContent), "utf8"));
    const { fake, adapter } = createAdapter({
      outputFiles: { structured_content: { file_id: "file-sc" } },
      inlineContent: { middle_json: JSON.stringify(middlePayload) },
      contentById: { "file-sc": gzipped },
    });
    const result = await adapter.parse(makeSource());
    expect(result.title).toBe("Quarterly Review");
    expect(result.tables[0]?.html).toContain("<table>");
    const contentRequests = fake.requests.filter((request) =>
      request.path.startsWith("/v1/files/"),
    );
    expect(contentRequests).toHaveLength(1);
    expect(contentRequests[0]?.path).toBe("/v1/files/file-sc/content");
  });

  it("falls back to middle_json when structured_content is unavailable", async () => {
    const { adapter } = createAdapter(
      {
        polls: [
          {
            task_id: "task-1",
            status: "completed",
            files: [
              {
                parse: {},
                output_files: { middle_json: { file_id: "file-middle" } },
              },
            ],
          },
        ],
        contentById: { "file-middle": JSON.stringify(middlePayload) },
      },
      { version: "4.0.12" },
    );
    const result = await adapter.parse(makeSource());
    expect(result.parserVersion).toBe("4.0.12");
    expect(result.title).toBe("sample");
    expect(result.pages).toHaveLength(1);
    expect(result.tables).toHaveLength(1);
  });

  it("fails without retry when the task is failed or canceled", async () => {
    for (const status of ["failed", "canceled"]) {
      const { fake, adapter } = createAdapter({
        polls: [{ task_id: "task-1", status, error: "engine failure" }],
      });
      const error = await captureParserError(() => adapter.parse(makeSource()));
      expect(error.code).toBe("task_failed");
      expect(error.retryable).toBe(false);
      expect(error.message).toContain(status);
      expect(fake.pollCount()).toBe(1);
      expect(fake.requests.filter((request) => request.path.startsWith("/v1/files/"))).toHaveLength(
        0,
      );
    }
  });

  it("times out polling with a retryable timeout error", async () => {
    const { fake, adapter } = createAdapter(
      { polls: [{ task_id: "task-1", status: "processing" }] },
      { timeoutMs: 5, pollIntervalMs: 1 },
    );
    const nowSpy = vi.spyOn(Date, "now").mockReturnValue(1_000_000);
    try {
      const error = await captureParserError(() => adapter.parse(makeSource()));
      expect(error.code).toBe("timeout");
      expect(error.retryable).toBe(true);
      expect(error.message).toContain("timed out");
      expect(fake.pollCount()).toBe(5);
    } finally {
      nowSpy.mockRestore();
    }
  });

  it("retries 503 and 429 responses per request", async () => {
    let uploadAttempts = 0;
    const { fake, adapter } = createAdapter(
      outputOptions({
        intercept: (request) => {
          if (request.method === "POST" && request.path === "/v1/uploads") {
            uploadAttempts += 1;
            if (uploadAttempts === 1) return new Response("busy", { status: 503 });
            if (uploadAttempts === 2) return new Response("slow down", { status: 429 });
          }
          return undefined;
        },
      }),
    );
    const result = await adapter.parse(makeSource());
    expect(result.title).toBe("Quarterly Review");
    expect(uploadAttempts).toBe(3);
    expect(
      fake.requests.filter(
        (request) => request.method === "POST" && request.path === "/v1/uploads",
      ),
    ).toHaveLength(3);
  });

  it("retries network errors then succeeds", async () => {
    let taskAttempts = 0;
    const { adapter } = createAdapter(
      outputOptions({
        intercept: (request) => {
          if (request.method === "POST" && request.path === "/v1/tasks") {
            taskAttempts += 1;
            if (taskAttempts === 1) throw new TypeError("fetch failed");
          }
          return undefined;
        },
      }),
    );
    await expect(adapter.parse(makeSource())).resolves.toMatchObject({
      title: "Quarterly Review",
    });
    expect(taskAttempts).toBe(2);
  });

  it("exhausts 5xx retries with method, path, status, attempt and truncated body", async () => {
    const { fake, adapter } = createAdapter(
      outputOptions({
        intercept: (request) => {
          if (request.method === "POST" && request.path === "/v1/uploads") {
            return new Response(`upstream failure ${"y".repeat(2_000)}`, { status: 500 });
          }
          return undefined;
        },
      }),
    );
    const error = await captureParserError(() => adapter.parse(makeSource()));
    expect(error.code).toBe("http_error");
    expect(error.retryable).toBe(true);
    expect(error.status).toBe(500);
    expect(error.message).toContain("POST /v1/uploads");
    expect(error.message).toContain("500");
    expect(error.message).toContain("attempt 5");
    expect(error.message).not.toContain("y".repeat(600));
    expect(
      fake.requests.filter(
        (request) => request.method === "POST" && request.path === "/v1/uploads",
      ),
    ).toHaveLength(5);
  });

  it("does not retry non-429 4xx responses and truncates the body", async () => {
    const { fake, adapter } = createAdapter(
      outputOptions({
        intercept: (request) => {
          if (request.method === "POST" && request.path === "/v1/tasks") {
            return new Response(`bad request ${"z".repeat(1_000)}`, { status: 400 });
          }
          return undefined;
        },
      }),
    );
    const error = await captureParserError(() => adapter.parse(makeSource()));
    expect(error.code).toBe("http_error");
    expect(error.retryable).toBe(false);
    expect(error.status).toBe(400);
    expect(error.message).toContain("POST /v1/tasks");
    expect(error.message).toContain("attempt 1");
    expect(error.message).not.toContain("z".repeat(600));
    expect(
      fake.requests.filter((request) => request.method === "POST" && request.path === "/v1/tasks"),
    ).toHaveLength(1);
  });

  it("times out individual requests and retries them", async () => {
    let calls = 0;
    const fetchImpl = (async () => {
      calls += 1;
      return await new Promise<Response>(() => {});
    }) as typeof fetch;
    const adapter = new MinerUAdapter(mineruConfig({ requestTimeoutMs: 5 }), {
      fetchImpl,
      sleep: async () => {},
      retry: fastRetry(),
    });
    const error = await captureParserError(() => adapter.parse(makeSource()));
    expect(error.code).toBe("timeout");
    expect(error.retryable).toBe(true);
    expect(error.message).toContain("attempt 5");
    expect(calls).toBe(5);
  });

  it("rejects invalid JSON and missing pages as non-retryable invalid_output", async () => {
    const cases: FakeMineruOptions[] = [
      {
        outputFiles: { structured_content: { file_id: "file-sc" } },
        contentById: { "file-sc": "{not json" },
      },
      {
        outputFiles: { structured_content: { file_id: "file-sc" } },
        contentById: { "file-sc": JSON.stringify({ pages: [] }) },
      },
      {
        outputFiles: { structured_content: { file_id: "file-sc" } },
        contentById: { "file-sc": JSON.stringify({ pages: "nope" }) },
      },
      {
        polls: [{ task_id: "task-1", status: "completed" }],
      },
    ];
    for (const fakeOptions of cases) {
      const { fake, adapter } = createAdapter(fakeOptions);
      const error = await captureParserError(() => adapter.parse(makeSource()));
      expect(error.code).toBe("invalid_output");
      expect(error.retryable).toBe(false);
      expect(fake.requests.filter((request) => request.path.startsWith("/v1/files/"))).toHaveLength(
        fakeOptions.polls ? 0 : 1,
      );
    }
  });

  it("aborts before fetching when the signal is already aborted", async () => {
    const { fake, adapter } = createAdapter();
    const controller = new AbortController();
    controller.abort();
    const error = await captureParserError(() =>
      adapter.parse(makeSource(), { signal: controller.signal }),
    );
    expect(error.code).toBe("aborted");
    expect(error.retryable).toBe(false);
    expect(fake.requests).toHaveLength(0);
  });

  it("aborts polling without retrying when the signal aborts mid-flight", async () => {
    const controller = new AbortController();
    const { fake, adapter } = createAdapter(
      outputOptions({
        intercept: (request) => {
          if (request.method === "GET" && request.path === "/v1/tasks/task-1") {
            queueMicrotask(() => controller.abort());
          }
          return undefined;
        },
      }),
    );
    const error = await captureParserError(() =>
      adapter.parse(makeSource(), { signal: controller.signal }),
    );
    expect(error.code).toBe("aborted");
    expect(error.retryable).toBe(false);
    expect(fake.pollCount()).toBeLessThanOrEqual(1);
  });

  it("reuses a verified raw cache on hit and overwrites corrupt entries on miss", async () => {
    const cacheDir = makeCacheDir();
    const source = makeSource();
    const first = createAdapter();
    const result = await first.adapter.parse(source, { cacheDir });
    expect(result.cacheHit).toBe(false);
    expect(first.fake.requests.length).toBeGreaterThan(0);

    const cacheRoot = path.join(
      cacheDir,
      source.sourceHash.slice(0, 2),
      source.sourceHash,
      result.parserFingerprint,
    );
    const manifestPath = path.join(cacheRoot, "manifest.json");
    expect(existsSync(manifestPath)).toBe(true);
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as {
      files: Record<string, { name: string; sha256: string; bytes: number }>;
      metadata: Record<string, unknown>;
    };
    expect(Object.keys(manifest.files).sort()).toEqual(["middle_json", "structured_content"]);
    expect(manifest.metadata).toMatchObject({
      taskId: "task-1",
      rawStatus: "completed",
      parserVersion: "4.0.12",
    });
    for (const entry of Object.values(manifest.files)) {
      const bytes = readFileSync(path.join(cacheRoot, entry.name));
      expect(bytes.byteLength).toBe(entry.bytes);
      expect(sha256Hex(bytes)).toBe(entry.sha256);
    }

    let fetchCalled = false;
    const offline = new MinerUAdapter(mineruConfig(), {
      fetchImpl: (async () => {
        fetchCalled = true;
        throw new Error("cache hit must not fetch");
      }) as typeof fetch,
      sleep: async () => {},
      retry: fastRetry(),
    });
    const cached = await offline.parse(source, { cacheDir });
    expect(fetchCalled).toBe(false);
    expect(cached.cacheHit).toBe(true);
    expect(cached.title).toBe(result.title);
    expect(cached.pages).toEqual(result.pages);
    expect(cached.blocks).toEqual(result.blocks);
    expect(cached.parserVersion).toBe(result.parserVersion);
    expect(cached.metadata).toEqual(result.metadata);

    const structuredEntry = manifest.files.structured_content;
    expect(structuredEntry).toBeDefined();
    writeFileSync(path.join(cacheRoot, structuredEntry?.name ?? ""), "{corrupt");
    const refetch = createAdapter(
      outputOptions({
        contentById: {
          "file-sc": JSON.stringify({ ...structuredContent, pages: structuredContent.pages }),
          "file-middle": JSON.stringify(middlePayload),
        },
      }),
    );
    const afterCorruptFile = await refetch.adapter.parse(source, { cacheDir });
    expect(afterCorruptFile.cacheHit).toBe(false);
    expect(refetch.fake.requests.length).toBeGreaterThan(0);
    const rewritten = JSON.parse(readFileSync(manifestPath, "utf8")) as {
      files: Record<string, { name: string; sha256: string; bytes: number }>;
    };
    const rewrittenEntry = rewritten.files.structured_content;
    expect(sha256Hex(readFileSync(path.join(cacheRoot, rewrittenEntry?.name ?? "")))).toBe(
      rewrittenEntry?.sha256,
    );

    const hitAgain = await offline.parse(source, { cacheDir });
    expect(hitAgain.cacheHit).toBe(true);

    writeFileSync(manifestPath, "{not a manifest");
    const refetchManifest = createAdapter();
    const afterCorruptManifest = await refetchManifest.adapter.parse(source, { cacheDir });
    expect(afterCorruptManifest.cacheHit).toBe(false);
    expect((await offline.parse(source, { cacheDir })).cacheHit).toBe(true);
  });

  it("writes the raw cache before normalization fails", async () => {
    const cacheDir = makeCacheDir();
    const source = makeSource();
    const { adapter } = createAdapter({
      outputFiles: { structured_content: { file_id: "file-sc" } },
      contentById: { "file-sc": JSON.stringify({ pages: [{}] }) },
    });
    const error = await captureParserError(() => adapter.parse(source, { cacheDir }));
    expect(error.code).toBe("invalid_output");
    expect(error.retryable).toBe(false);
    const fingerprint = await adapter.fingerprint(source);
    const manifestPath = path.join(
      cacheDir,
      source.sourceHash.slice(0, 2),
      source.sourceHash,
      fingerprint,
      "manifest.json",
    );
    expect(existsSync(manifestPath)).toBe(true);
  });
});
