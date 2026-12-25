export interface FakeMineruRequest {
  method: string;
  url: string;
  path: string;
  headers: Record<string, string>;
  bodyBytes?: Uint8Array;
  jsonBody?: unknown;
}

export interface FakeMineruOptions {
  uploadId?: string;
  uploadUrl?: string;
  uploadHeaders?: Record<string, string>;
  completeFileId?: string;
  taskId?: string;
  parserVersion?: string;
  polls?: Array<Record<string, unknown>>;
  outputFiles?: Record<string, { file_id: string }>;
  inlineContent?: Record<string, string>;
  contentById?: Record<string, string | Uint8Array>;
  intercept?: (
    request: FakeMineruRequest,
    callIndex: number,
  ) => Response | undefined | Promise<Response | undefined>;
}

export interface FakeMineru {
  fetchImpl: typeof fetch;
  requests: FakeMineruRequest[];
  pollCount: () => number;
}

function headersToRecord(headers: RequestInit["headers"]): Record<string, string> {
  return Object.fromEntries(new Headers(headers).entries());
}

function bodyToBytes(body: RequestInit["body"]): Uint8Array | undefined {
  if (body === undefined || body === null) return undefined;
  if (typeof body === "string") return new TextEncoder().encode(body);
  if (body instanceof Uint8Array) return new Uint8Array(body);
  if (body instanceof ArrayBuffer) return new Uint8Array(body);
  return undefined;
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

export function createFakeMineru(options: FakeMineruOptions = {}): FakeMineru {
  const uploadId = options.uploadId ?? "upload-1";
  const uploadUrl = options.uploadUrl ?? `/upload/${uploadId}`;
  const uploadHeaders = options.uploadHeaders ?? { "X-Upload-Token": "upload-token" };
  const completeFileId = options.completeFileId ?? "file-1";
  const taskId = options.taskId ?? "task-1";
  const parserVersion = options.parserVersion ?? "4.0.12";
  const outputFiles = options.outputFiles ?? {};
  const inlineContent = options.inlineContent ?? {};
  const contentById = options.contentById ?? {};
  const polls = options.polls ?? [
    {
      task_id: taskId,
      status: "completed",
      files: [
        {
          parse: { parser_version: parserVersion },
          output_files: outputFiles,
          content: inlineContent,
        },
      ],
    },
  ];

  const requests: FakeMineruRequest[] = [];
  let pollsServed = 0;

  const fetchImpl = (async (
    input: string | URL | Request,
    init?: RequestInit,
  ): Promise<Response> => {
    const url =
      typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const method = (init?.method ?? "GET").toUpperCase();
    const path = new URL(url).pathname;
    const bodyBytes = bodyToBytes(init?.body);
    let jsonBody: unknown;
    if (bodyBytes) {
      const text = new TextDecoder().decode(bodyBytes);
      try {
        jsonBody = JSON.parse(text);
      } catch {
        jsonBody = undefined;
      }
    }
    const request: FakeMineruRequest = {
      method,
      url,
      path,
      headers: headersToRecord(init?.headers),
      bodyBytes,
      jsonBody,
    };
    const callIndex = requests.length;
    requests.push(request);

    const override = await options.intercept?.(request, callIndex);
    if (override) return override;

    if (method === "POST" && path === "/v1/uploads") {
      return jsonResponse({
        id: uploadId,
        upload_url: uploadUrl,
        upload_headers: uploadHeaders,
      });
    }
    if (method === "PUT" && path.startsWith("/upload/")) {
      return new Response(null, { status: 200 });
    }
    if (method === "POST" && path === `/v1/uploads/${uploadId}/complete`) {
      return jsonResponse({ file: { id: completeFileId } });
    }
    if (method === "POST" && path === "/v1/tasks") {
      return jsonResponse({ task_id: taskId, status: "pending" });
    }
    if (method === "GET" && path === `/v1/tasks/${taskId}`) {
      const index = Math.min(pollsServed, polls.length - 1);
      pollsServed += 1;
      return jsonResponse(polls[index]);
    }
    if (method === "GET") {
      const match = /^\/v1\/files\/([^/]+)\/content$/.exec(path);
      if (match) {
        const fileId = decodeURIComponent(match[1] ?? "");
        const content = contentById[fileId];
        if (content === undefined) return jsonResponse({ error: `unknown file ${fileId}` }, 404);
        if (typeof content === "string") return new Response(content, { status: 200 });
        return new Response(Buffer.from(content), { status: 200 });
      }
    }
    return jsonResponse({ error: `${method} ${path} not found` }, 404);
  }) as typeof fetch;

  return {
    fetchImpl,
    requests,
    pollCount: () => pollsServed,
  };
}
