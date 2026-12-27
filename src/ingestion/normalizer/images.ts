interface DecodedImage {
  mimeType: string;
  ext: string;
  data: Uint8Array;
}

function decodeBase64(payload: string): Uint8Array | null {
  if (payload.length === 0) return null;
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(payload)) return null;
  if (payload.length % 4 === 1) return null;
  if (payload.includes("=") && payload.length % 4 !== 0) return null;
  const buffer = Buffer.from(payload, "base64");
  if (buffer.length === 0) return null;
  return new Uint8Array(buffer);
}

function decodeImageDataUri(value: unknown): DecodedImage | null {
  if (typeof value !== "string") return null;
  const match = /^data:image\/(jpeg|jpg|png|webp);base64,([\s\S]*)$/i.exec(value.trim());
  if (!match) return null;
  const mimeRaw = match[1]?.toLowerCase();
  const payloadRaw = match[2];
  if (!mimeRaw || payloadRaw === undefined) return null;
  const bytes = decodeBase64(payloadRaw.replace(/\s+/g, ""));
  if (!bytes) return null;
  if (mimeRaw === "png") return { mimeType: "image/png", ext: "png", data: bytes };
  if (mimeRaw === "webp") return { mimeType: "image/webp", ext: "webp", data: bytes };
  return { mimeType: "image/jpeg", ext: "jpg", data: bytes };
}

function inferMimeFromSource(source: unknown): { mimeType: string; ext: string } | null {
  if (typeof source !== "string") return null;
  const pathPart = source.split(/[?#]/)[0] ?? "";
  const lower = pathPart.toLowerCase();
  if (lower.endsWith(".png")) return { mimeType: "image/png", ext: "png" };
  if (lower.endsWith(".jpg") || lower.endsWith(".jpeg")) {
    return { mimeType: "image/jpeg", ext: "jpg" };
  }
  if (lower.endsWith(".webp")) return { mimeType: "image/webp", ext: "webp" };
  return null;
}

function inferMimeFromBytes(bytes: Uint8Array): { mimeType: string; ext: string } | null {
  if (
    bytes.length >= 8 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47 &&
    bytes[4] === 0x0d &&
    bytes[5] === 0x0a &&
    bytes[6] === 0x1a &&
    bytes[7] === 0x0a
  ) {
    return { mimeType: "image/png", ext: "png" };
  }
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return { mimeType: "image/jpeg", ext: "jpg" };
  }
  if (
    bytes.length >= 12 &&
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50
  ) {
    return { mimeType: "image/webp", ext: "webp" };
  }
  return null;
}

export function extractImageAsset(block: Record<string, unknown>): DecodedImage | null {
  const fromSource = decodeImageDataUri(block.image_source);
  if (fromSource) return fromSource;

  const base64Value = block.image_base64;
  if (typeof base64Value !== "string") return null;
  const fromBase64Uri = decodeImageDataUri(base64Value);
  if (fromBase64Uri) return fromBase64Uri;

  const payload = base64Value.trim().replace(/\s+/g, "");
  const bytes = decodeBase64(payload);
  if (!bytes) return null;
  const mime = inferMimeFromSource(block.image_source) ?? inferMimeFromBytes(bytes);
  if (!mime) return null;
  return { mimeType: mime.mimeType, ext: mime.ext, data: bytes };
}
