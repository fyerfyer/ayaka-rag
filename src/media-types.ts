export interface ImageFormat {
  readonly mimeType: string;
  readonly ext: string;
}

export const EXTENSION_MIME_TYPES: Readonly<Record<string, string>> = {
  pdf: "application/pdf",
  doc: "application/msword",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  ppt: "application/vnd.ms-powerpoint",
  pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  xls: "application/vnd.ms-excel",
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  rtf: "application/rtf",
  odt: "application/vnd.oasis.opendocument.text",
  ods: "application/vnd.oasis.opendocument.spreadsheet",
  odp: "application/vnd.oasis.opendocument.presentation",
  epub: "application/epub+zip",
  ofd: "application/ofd",
  html: "text/html",
  htm: "text/html",
  mhtml: "multipart/related",
  csv: "text/csv",
  tsv: "text/tab-separated-values",
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  webp: "image/webp",
  bmp: "image/bmp",
};

export const ADDITIONAL_SUPPORTED_MIME_TYPES: readonly string[] = [
  "text/rtf",
  "message/rfc822",
  "application/x-mimearchive",
  "application/csv",
  "image/x-ms-bmp",
];

export const IMAGE_FORMATS: Readonly<Record<string, ImageFormat>> = {
  "image/png": { mimeType: "image/png", ext: "png" },
  "image/jpeg": { mimeType: "image/jpeg", ext: "jpg" },
  "image/jpg": { mimeType: "image/jpeg", ext: "jpg" },
  "image/webp": { mimeType: "image/webp", ext: "webp" },
  "image/bmp": { mimeType: "image/bmp", ext: "bmp" },
  "image/x-ms-bmp": { mimeType: "image/bmp", ext: "bmp" },
};

export const SUPPORTED_EXTENSIONS: ReadonlySet<string> = new Set(Object.keys(EXTENSION_MIME_TYPES));

export const SUPPORTED_MIME_TYPES: ReadonlySet<string> = new Set([
  ...Object.values(EXTENSION_MIME_TYPES),
  ...ADDITIONAL_SUPPORTED_MIME_TYPES,
]);

export function extensionOf(filename: string): string | undefined {
  const base = filename.replace(/\\/g, "/").split("/").pop() ?? "";
  const dot = base.lastIndexOf(".");
  if (dot <= 0 || dot === base.length - 1) return undefined;
  return base.slice(dot + 1).toLowerCase();
}

export function normalizeMimeType(mimeType: string | undefined): string | undefined {
  if (!mimeType) return undefined;
  const normalized = mimeType.split(";")[0]?.trim().toLowerCase();
  return normalized && normalized.length > 0 ? normalized : undefined;
}

export function inferMimeTypeFromFilename(filename: string): string | undefined {
  const extension = extensionOf(filename);
  return extension === undefined ? undefined : EXTENSION_MIME_TYPES[extension];
}

export function imageFormatForExtension(extension: string): ImageFormat | null {
  const normalized = extension.trim().replace(/^\./, "").toLowerCase();
  if (normalized.length === 0) return null;
  const mimeType = EXTENSION_MIME_TYPES[normalized];
  if (mimeType === undefined) return null;
  return IMAGE_FORMATS[mimeType] ?? null;
}

export function imageFormatFromPath(pathOrName: string): ImageFormat | null {
  const extension = extensionOf(pathOrName);
  return extension === undefined ? null : imageFormatForExtension(extension);
}

export function imageMimeTypeForPath(pathOrName: string): string {
  return imageFormatFromPath(pathOrName)?.mimeType ?? "application/octet-stream";
}
