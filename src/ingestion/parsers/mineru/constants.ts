export const RETRIES = 4;
export const DEFAULT_MIN_TIMEOUT_MS = 1_000;
export const DEFAULT_MAX_TIMEOUT_MS = 8_000;
export const MAX_DETAIL_CHARS = 500;

export const SUPPORTED_EXTENSIONS = new Set([
  "pdf",
  "doc",
  "docx",
  "ppt",
  "pptx",
  "xls",
  "xlsx",
  "rtf",
  "odt",
  "ods",
  "odp",
  "epub",
  "ofd",
  "html",
  "htm",
  "mhtml",
  "csv",
  "tsv",
  "png",
  "jpg",
  "jpeg",
  "webp",
  "bmp",
]);

export const SUPPORTED_MIME_TYPES = new Set([
  "application/pdf",
  "application/msword",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  "application/vnd.ms-powerpoint",
  "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  "application/vnd.ms-excel",
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  "application/rtf",
  "text/rtf",
  "application/vnd.oasis.opendocument.text",
  "application/vnd.oasis.opendocument.spreadsheet",
  "application/vnd.oasis.opendocument.presentation",
  "application/epub+zip",
  "application/ofd",
  "text/html",
  "multipart/related",
  "message/rfc822",
  "application/x-mimearchive",
  "text/csv",
  "application/csv",
  "text/tab-separated-values",
  "image/png",
  "image/jpeg",
  "image/webp",
  "image/bmp",
  "image/x-ms-bmp",
]);

export const REQUIRED_OUTPUTS = ["structured_content", "middle_json"] as const;
export const TERMINAL_STATUSES = new Set([
  "completed",
  "partial",
  "failed",
  "canceled",
  "cancelled",
]);
