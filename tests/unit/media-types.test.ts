import { describe, expect, it } from "vitest";
import {
  ADDITIONAL_SUPPORTED_MIME_TYPES,
  EXTENSION_MIME_TYPES,
  extensionOf,
  IMAGE_FORMATS,
  imageFormatForExtension,
  imageFormatFromPath,
  imageMimeTypeForPath,
  inferMimeTypeFromFilename,
  normalizeMimeType,
  SUPPORTED_EXTENSIONS,
  SUPPORTED_MIME_TYPES,
} from "../../src/media-types.js";

describe("media types", () => {
  it("derives supported extensions and MIME types from one shared table", () => {
    expect([...SUPPORTED_EXTENSIONS].sort()).toEqual(Object.keys(EXTENSION_MIME_TYPES).sort());
    for (const mimeType of Object.values(EXTENSION_MIME_TYPES)) {
      expect(SUPPORTED_MIME_TYPES.has(mimeType), mimeType).toBe(true);
    }
    for (const mimeType of ADDITIONAL_SUPPORTED_MIME_TYPES) {
      expect(SUPPORTED_MIME_TYPES.has(mimeType), mimeType).toBe(true);
    }
    const expected: Record<string, string> = {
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
    for (const [extension, mimeType] of Object.entries(expected)) {
      expect(inferMimeTypeFromFilename(`file.${extension}`), extension).toBe(mimeType);
    }
    for (const alias of [
      "image/x-ms-bmp",
      "application/csv",
      "text/rtf",
      "message/rfc822",
      "application/x-mimearchive",
    ]) {
      expect(SUPPORTED_MIME_TYPES.has(alias), alias).toBe(true);
    }
    expect(SUPPORTED_MIME_TYPES.has("image/gif")).toBe(false);
    expect(SUPPORTED_MIME_TYPES.has("text/plain")).toBe(false);
  });

  it("normalizes extensions and MIME types and leaves unknown inputs undefined", () => {
    expect(extensionOf("PAGE.PDF")).toBe("pdf");
    expect(extensionOf("dir/sub/file.tar.gz")).toBe("gz");
    expect(extensionOf("C:\\docs\\scan.BMP")).toBe("bmp");
    expect(extensionOf(".hidden")).toBeUndefined();
    expect(extensionOf("trailing.")).toBeUndefined();
    expect(extensionOf("noext")).toBeUndefined();
    expect(extensionOf("")).toBeUndefined();

    expect(inferMimeTypeFromFilename("scan.BMP")).toBe("image/bmp");
    expect(inferMimeTypeFromFilename("archive.exe")).toBeUndefined();
    expect(inferMimeTypeFromFilename("image.gif")).toBeUndefined();
    expect(inferMimeTypeFromFilename("noext")).toBeUndefined();
    expect(inferMimeTypeFromFilename("")).toBeUndefined();

    expect(normalizeMimeType(" Text/HTML ; charset=utf-8 ")).toBe("text/html");
    expect(normalizeMimeType("IMAGE/X-MS-BMP")).toBe("image/x-ms-bmp");
    expect(normalizeMimeType("   ")).toBeUndefined();
    expect(normalizeMimeType("; charset=utf-8")).toBeUndefined();
    expect(normalizeMimeType(undefined)).toBeUndefined();
  });

  it("normalizes image formats including BMP aliases and rejects non-image paths", () => {
    expect(IMAGE_FORMATS["image/bmp"]).toEqual({ mimeType: "image/bmp", ext: "bmp" });
    expect(IMAGE_FORMATS["image/x-ms-bmp"]).toEqual({ mimeType: "image/bmp", ext: "bmp" });
    expect(IMAGE_FORMATS["image/jpeg"]).toEqual({ mimeType: "image/jpeg", ext: "jpg" });
    expect(imageFormatForExtension("png")).toEqual({ mimeType: "image/png", ext: "png" });
    expect(imageFormatForExtension(".BMP")).toEqual({ mimeType: "image/bmp", ext: "bmp" });
    expect(imageFormatForExtension("jpg")).toEqual({ mimeType: "image/jpeg", ext: "jpg" });
    expect(imageFormatForExtension("jpeg")).toEqual({ mimeType: "image/jpeg", ext: "jpg" });
    expect(imageFormatForExtension("webp")).toEqual({ mimeType: "image/webp", ext: "webp" });
    expect(imageFormatForExtension("gif")).toBeNull();
    expect(imageFormatForExtension("")).toBeNull();
    expect(imageFormatFromPath("dir/sub/chart.BMP")).toEqual({
      mimeType: "image/bmp",
      ext: "bmp",
    });
    expect(imageFormatFromPath("photo.JPEG")).toEqual({ mimeType: "image/jpeg", ext: "jpg" });
    expect(imageFormatFromPath("noext")).toBeNull();
    expect(imageMimeTypeForPath("bitmap.bmp")).toBe("image/bmp");
    expect(imageMimeTypeForPath("figure.png")).toBe("image/png");
    expect(imageMimeTypeForPath("photo.jpeg")).toBe("image/jpeg");
    expect(imageMimeTypeForPath("shot.webp")).toBe("image/webp");
    expect(imageMimeTypeForPath("blob.bin")).toBe("application/octet-stream");
    expect(imageMimeTypeForPath("image.gif")).toBe("application/octet-stream");
  });
});
