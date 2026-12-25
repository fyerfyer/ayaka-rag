import { InvalidArgumentError } from "../errors.js";
import {
  type Block,
  type ImageAsset,
  makeBlockId,
  makeTableCellId,
  makeTableId,
  type Page,
  type Table,
  type TableCell,
} from "../models.js";
import { type ParsedTableGrid, parseHtmlTable, parseMarkdownTable } from "./tables.js";

export { NORMALIZER_VERSION } from "../models.js";

export interface NormalizeParsedInput {
  payload: Record<string, unknown>;
  auxiliaryPayload?: Record<string, unknown> | null;
  documentId: string;
  sourcePath: string;
  sourceHash: string;
  filename: string;
  parserVersion?: string | null;
  genericTitlePrefixes?: readonly string[];
}

export interface NormalizedDocument {
  title: string;
  pages: Page[];
  blocks: Block[];
  tables: Table[];
  cells: TableCell[];
  imageAssets: ImageAsset[];
  metadata: Record<string, unknown>;
}

const BLOCK_TYPE_MAP = new Map<string, string>([
  ["doc_title", "title"],
  ["title", "title"],
  ["paragraph_title", "heading"],
  ["text", "text"],
  ["list", "list"],
  ["list_item", "list"],
  ["table", "table"],
  ["image", "image"],
  ["chart", "image"],
  ["figure", "image"],
  ["formula", "formula"],
  ["equation", "formula"],
  ["interline_equation", "formula"],
  ["aside_text", "aside"],
  ["page_header", "aside"],
  ["page_footer", "aside"],
  ["page_number", "page_number"],
  ["footnote", "footnote"],
  ["code", "code"],
]);

const TABLE_CAPTION_KEYS = ["captions", "caption", "table_caption"] as const;
const TABLE_FOOTNOTE_KEYS = ["footnotes", "footnote", "table_footnote"] as const;
const IMAGE_CAPTION_KEYS = ["captions", "caption", "image_caption"] as const;
const IMAGE_FOOTNOTE_KEYS = ["footnotes", "footnote", "image_footnote"] as const;

const HTML_SEARCH_KEYS = [
  "html",
  "table_html",
  "table_body",
  "content",
  "blocks",
  "lines",
  "spans",
  "children",
] as const;

const HTML_SKIP_KEYS = new Set(["image_source", "image_base64", "image_path", "image_url"]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function uniqueNonEmpty(values: readonly string[]): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const value of values) {
    const trimmed = value.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    result.push(trimmed);
  }
  return result;
}

function extractText(value: unknown): string {
  if (typeof value === "string") return value.trim();
  if (typeof value === "number") return Number.isFinite(value) ? String(value) : "";
  if (Array.isArray(value)) {
    return value
      .map((item) => extractText(item))
      .filter((part) => part.length > 0)
      .join("\n")
      .trim();
  }
  if (isRecord(value)) {
    if (value.content !== undefined) {
      const contentText = extractText(value.content);
      if (contentText) return contentText;
    }
    if (value.hyperlink !== undefined) {
      const hyperlink = value.hyperlink;
      if (typeof hyperlink === "string") return hyperlink.trim();
      if (isRecord(hyperlink)) {
        if (hyperlink.content !== undefined) {
          const hyperlinkText = extractText(hyperlink.content);
          if (hyperlinkText) return hyperlinkText;
        }
        if (typeof hyperlink.url === "string") return hyperlink.url.trim();
      }
    }
    if (value.text !== undefined) {
      const textValue = extractText(value.text);
      if (textValue) return textValue;
    }
    if (typeof value.url === "string") return value.url.trim();
  }
  return "";
}

function extractDeepText(value: unknown): string {
  const direct = extractText(value);
  if (direct) return direct;
  if (Array.isArray(value)) {
    return value
      .map((item) => extractDeepText(item))
      .filter((part) => part.length > 0)
      .join("\n")
      .trim();
  }
  if (isRecord(value)) {
    for (const key of ["blocks", "lines", "spans", "children", "content", "text"]) {
      if (value[key] === undefined) continue;
      const text = extractDeepText(value[key]);
      if (text) return text;
    }
  }
  return "";
}

function extractBlockBody(block: Record<string, unknown>): string {
  if (block.content !== undefined) return extractText(block.content);
  if (block.text !== undefined) return extractText(block.text);
  return "";
}

function extractTextList(value: unknown): string[] {
  if (value === null || value === undefined) return [];
  if (typeof value === "string") {
    const trimmed = value.trim();
    return trimmed ? [trimmed] : [];
  }
  if (typeof value === "number") return Number.isFinite(value) ? [String(value)] : [];
  if (Array.isArray(value)) {
    return value.flatMap((item) => extractTextList(item));
  }
  if (isRecord(value)) {
    const text = value.content !== undefined ? extractText(value.content) : extractText(value);
    return text ? [text] : [];
  }
  return [];
}

function collectTextFields(block: Record<string, unknown>, keys: readonly string[]): string[] {
  const result: string[] = [];
  for (const key of keys) {
    if (block[key] !== undefined) result.push(...extractTextList(block[key]));
  }
  return result;
}

function collectAuxChildNotes(block: Record<string, unknown>): {
  captions: string[];
  footnotes: string[];
} {
  const captions: string[] = [];
  const footnotes: string[] = [];
  const children = Array.isArray(block.blocks)
    ? block.blocks
    : Array.isArray(block.children)
      ? block.children
      : [];
  for (const child of children) {
    if (!isRecord(child)) continue;
    const childType = typeof child.type === "string" ? child.type.toLowerCase() : "";
    const isCaption = childType.includes("caption");
    const isFootnote = childType.includes("footnote");
    if (!isCaption && !isFootnote) continue;
    const text =
      extractDeepText(child.content) ||
      extractDeepText(child.text) ||
      extractDeepText(child.blocks) ||
      extractDeepText(child.spans);
    if (!text) continue;
    if (isCaption) captions.push(text);
    else footnotes.push(text);
  }
  return { captions, footnotes };
}

function collectTableNotes(
  primary: Record<string, unknown>,
  aux: Record<string, unknown> | null,
): { captions: string[]; footnotes: string[] } {
  const captions = [...collectTextFields(primary, TABLE_CAPTION_KEYS)];
  const footnotes = [...collectTextFields(primary, TABLE_FOOTNOTE_KEYS)];
  if (aux) {
    captions.push(...collectTextFields(aux, TABLE_CAPTION_KEYS));
    footnotes.push(...collectTextFields(aux, TABLE_FOOTNOTE_KEYS));
    const childNotes = collectAuxChildNotes(aux);
    captions.push(...childNotes.captions);
    footnotes.push(...childNotes.footnotes);
  }
  return {
    captions: uniqueNonEmpty(captions),
    footnotes: uniqueNonEmpty(footnotes),
  };
}

function collectImageNotes(block: Record<string, unknown>): {
  captions: string[];
  footnotes: string[];
} {
  return {
    captions: uniqueNonEmpty(collectTextFields(block, IMAGE_CAPTION_KEYS)),
    footnotes: uniqueNonEmpty(collectTextFields(block, IMAGE_FOOTNOTE_KEYS)),
  };
}

function readPageIndex(record: Record<string, unknown>): number | null {
  const value = record.page_idx;
  if (typeof value === "number" && Number.isInteger(value) && value >= 0) return value;
  return null;
}

function readBbox(value: unknown): number[] | null {
  if (!Array.isArray(value) || value.length !== 4) return null;
  const numbers: number[] = [];
  for (const item of value) {
    if (typeof item !== "number" || !Number.isFinite(item)) return null;
    numbers.push(item);
  }
  return numbers;
}

function readLevel(value: unknown, fallback: number): number {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  return fallback;
}

function mapBlockType(rawType: string): string {
  return BLOCK_TYPE_MAP.get(rawType) ?? rawType;
}

function stripFinalExtension(filename: string): string {
  const dotIndex = filename.lastIndexOf(".");
  if (dotIndex <= 0) return filename;
  return filename.slice(0, dotIndex);
}

function resolveTitle(
  firstTitleText: string | null,
  filename: string,
  genericTitlePrefixes: readonly string[],
): string {
  const trimmed = (firstTitleText ?? "").trim();
  if (!trimmed) return stripFinalExtension(filename);
  const lower = trimmed.toLowerCase();
  for (const prefix of genericTitlePrefixes) {
    const normalized = prefix.trim().toLowerCase();
    if (normalized && lower.startsWith(normalized)) return stripFinalExtension(filename);
  }
  return trimmed;
}

function collectPageSizes(
  payload: Record<string, unknown> | null | undefined,
): Map<number, { width: number | null; height: number | null }> {
  const sizes = new Map<number, { width: number | null; height: number | null }>();
  if (!payload) return sizes;
  const extensions = isRecord(payload.extensions) ? payload.extensions : null;
  const layout =
    extensions && isRecord(extensions.docvortex_layout) ? extensions.docvortex_layout : null;
  const layoutPages = layout && Array.isArray(layout.pages) ? layout.pages : [];
  for (const layoutPage of layoutPages) {
    if (!isRecord(layoutPage)) continue;
    const pageIdx = readPageIndex(layoutPage);
    if (pageIdx === null) continue;
    const width =
      typeof layoutPage.width_pt === "number" && Number.isFinite(layoutPage.width_pt)
        ? layoutPage.width_pt
        : null;
    const height =
      typeof layoutPage.height_pt === "number" && Number.isFinite(layoutPage.height_pt)
        ? layoutPage.height_pt
        : null;
    sizes.set(pageIdx, { width, height });
  }
  return sizes;
}

function collectAuxTableBlocks(
  aux: Record<string, unknown> | null,
): Map<number, Record<string, unknown>[]> {
  const result = new Map<number, Record<string, unknown>[]>();
  if (!aux) return result;

  const pushBlock = (pageIdx: number, block: Record<string, unknown>) => {
    if (typeof block.type !== "string") return;
    if (mapBlockType(block.type) !== "table") return;
    const list = result.get(pageIdx);
    if (list) list.push(block);
    else result.set(pageIdx, [block]);
  };

  const pages = Array.isArray(aux.pages) ? aux.pages : [];
  for (const rawPage of pages) {
    if (!isRecord(rawPage)) continue;
    const pageIdx = readPageIndex(rawPage);
    if (pageIdx === null || !Array.isArray(rawPage.blocks)) continue;
    for (const rawBlock of rawPage.blocks) {
      if (isRecord(rawBlock)) pushBlock(pageIdx, rawBlock);
    }
  }

  if (pages.length === 0 && Array.isArray(aux.blocks)) {
    for (const rawBlock of aux.blocks) {
      if (!isRecord(rawBlock)) continue;
      const pageIdx = readPageIndex(rawBlock);
      if (pageIdx === null) continue;
      pushBlock(pageIdx, rawBlock);
    }
  }

  return result;
}

function findHtmlString(value: unknown): string | null {
  if (typeof value === "string") return /<table/i.test(value) ? value : null;
  if (Array.isArray(value)) {
    for (const item of value) {
      const found = findHtmlString(item);
      if (found) return found;
    }
    return null;
  }
  if (isRecord(value)) {
    for (const key of HTML_SEARCH_KEYS) {
      if (value[key] === undefined) continue;
      const found = findHtmlString(value[key]);
      if (found) return found;
    }
    for (const [key, child] of Object.entries(value)) {
      if ((HTML_SEARCH_KEYS as readonly string[]).includes(key)) continue;
      if (HTML_SKIP_KEYS.has(key)) continue;
      const found = findHtmlString(child);
      if (found) return found;
    }
  }
  return null;
}

function collectMarkdownCandidates(
  primary: Record<string, unknown>,
  aux: Record<string, unknown> | null,
): string[] {
  const candidates: string[] = [];
  const pushStringValues = (value: unknown) => {
    if (typeof value === "string") {
      candidates.push(value);
    } else if (Array.isArray(value)) {
      for (const item of value) pushStringValues(item);
    } else if (isRecord(value)) {
      if (value.content !== undefined) pushStringValues(value.content);
      if (typeof value.text === "string") candidates.push(value.text);
    }
  };

  for (const source of [primary, aux]) {
    if (!source) continue;
    pushStringValues(source.markdown);
    pushStringValues(source.table_markdown);
  }
  for (const source of [primary, aux]) {
    if (!source) continue;
    if (typeof source.content === "string") {
      candidates.push(source.content);
    } else if (source.content !== undefined) {
      const extracted = extractDeepText(source.content);
      if (extracted) candidates.push(extracted);
    }
  }
  return candidates;
}

function resolveTable(
  primary: Record<string, unknown>,
  aux: Record<string, unknown> | null,
): { grid: ParsedTableGrid | null; html: string; markdown: string } {
  const htmlCandidate = (aux ? findHtmlString(aux) : null) ?? findHtmlString(primary);
  let grid: ParsedTableGrid | null = null;
  let html = "";
  if (htmlCandidate) {
    const parsed = parseHtmlTable(htmlCandidate);
    if (parsed) {
      grid = parsed;
      html = htmlCandidate;
    }
  }

  let markdown = "";
  let markdownGrid: ParsedTableGrid | null = null;
  for (const candidate of collectMarkdownCandidates(primary, aux)) {
    const parsed = parseMarkdownTable(candidate);
    if (parsed) {
      markdown = candidate;
      markdownGrid = parsed;
      break;
    }
  }

  if (!grid && markdownGrid) grid = markdownGrid;
  return { grid, html, markdown };
}

function gridToText(grid: ParsedTableGrid): string {
  return grid.rows.map((row) => row.map((cell) => cell.text).join(" | ")).join("\n");
}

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

function extractImageAsset(block: Record<string, unknown>): DecodedImage | null {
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

function firstNonEmptyString(...values: unknown[]): string | undefined {
  for (const value of values) {
    if (typeof value === "string" && value.trim().length > 0) return value;
  }
  return undefined;
}

export function normalizeParsed(input: NormalizeParsedInput): NormalizedDocument {
  const rawPages = input.payload.pages;
  if (!Array.isArray(rawPages) || rawPages.length === 0) {
    throw new InvalidArgumentError(
      "normalizeParsed requires payload.pages to be a non-empty array",
    );
  }

  const aux = input.auxiliaryPayload ?? null;
  const primarySizes = collectPageSizes(input.payload);
  const auxSizes = collectPageSizes(aux);
  const auxTablesByPage = collectAuxTableBlocks(aux);

  const pages: Page[] = [];
  const blocks: Block[] = [];
  const tables: Table[] = [];
  const cells: TableCell[] = [];
  const imageAssets: ImageAsset[] = [];
  const sectionStack: Array<{ level: number; text: string }> = [];
  let firstTitleText: string | null = null;

  for (const rawPage of rawPages) {
    if (!isRecord(rawPage)) continue;
    const rawPageIndex = readPageIndex(rawPage);
    if (rawPageIndex === null) continue;
    const pageIndex = rawPageIndex + 1;
    const size = primarySizes.get(rawPageIndex) ?? auxSizes.get(rawPageIndex) ?? null;

    pages.push({
      documentId: input.documentId,
      pageIndex,
      width: size?.width ?? null,
      height: size?.height ?? null,
    });

    const rawBlocks = Array.isArray(rawPage.blocks) ? rawPage.blocks : [];
    let keptOrder = 0;
    let rawTableIndex = 0;
    let tablesOnPage = 0;

    for (const rawBlock of rawBlocks) {
      if (!isRecord(rawBlock)) continue;
      if (typeof rawBlock.type !== "string" || rawBlock.type.length === 0) continue;
      const originalType = rawBlock.type;
      const type = mapBlockType(originalType);
      const bbox = readBbox(rawBlock.bbox);
      const blockId = makeBlockId(input.documentId, pageIndex, keptOrder);

      if (type === "title" || type === "heading") {
        const headingText = extractBlockBody(rawBlock);
        if (type === "title" && firstTitleText === null) firstTitleText = headingText;
        if (!headingText) continue;
        const level = readLevel(rawBlock.level, type === "title" ? 1 : 2);
        while (true) {
          const last = sectionStack[sectionStack.length - 1];
          if (!last || last.level < level) break;
          sectionStack.pop();
        }
        sectionStack.push({ level, text: headingText });
        blocks.push({
          id: blockId,
          documentId: input.documentId,
          pageIndex,
          orderIndex: keptOrder,
          type,
          text: headingText,
          sectionPath: sectionStack.map((entry) => entry.text),
          bbox,
          level,
          metadata: { original_type: originalType },
        });
        keptOrder += 1;
        continue;
      }

      const sectionPath = sectionStack.map((entry) => entry.text);

      if (type === "table") {
        const auxTable = auxTablesByPage.get(rawPageIndex)?.[rawTableIndex] ?? null;
        rawTableIndex += 1;
        const { grid, html, markdown } = resolveTable(rawBlock, auxTable);
        const notes = collectTableNotes(rawBlock, auxTable);
        const gridText = grid ? gridToText(grid) : "";
        const fallbackText = grid ? "" : extractBlockBody(rawBlock);
        const text = grid ? gridText : fallbackText;
        if (!grid && !fallbackText) continue;

        let table: Table | null = null;
        if (grid) {
          const tableId = makeTableId(input.documentId, pageIndex, tablesOnPage);
          tablesOnPage += 1;
          table = {
            id: tableId,
            blockId,
            documentId: input.documentId,
            pageIndex,
            bbox,
            caption: notes.captions.join("\n"),
            footnotes: notes.footnotes,
            nRows: grid.nRows,
            nCols: grid.nCols,
            headerRows: grid.headerRows,
            headerCols: grid.headerCols,
            html,
            markdown,
            unit: "",
            scale: 1,
          };
          for (const cell of grid.cells) {
            cells.push({
              id: makeTableCellId(tableId, cell.rowIndex, cell.colIndex),
              tableId,
              documentId: input.documentId,
              rowIndex: cell.rowIndex,
              colIndex: cell.colIndex,
              rowSpan: cell.rowSpan,
              colSpan: cell.colSpan,
              text: cell.text,
              isHeader: cell.isHeader,
              rowHeaderPath: [],
              colHeaderPath: [],
              normalizedText: "",
              numberValue: null,
              unit: "",
              scale: 1,
            });
          }
        }

        blocks.push({
          id: blockId,
          documentId: input.documentId,
          pageIndex,
          orderIndex: keptOrder,
          type,
          text,
          sectionPath,
          bbox,
          level: null,
          metadata: { original_type: originalType },
        });
        if (table) tables.push(table);
        keptOrder += 1;
        continue;
      }

      if (type === "image") {
        const bodyText = extractBlockBody(rawBlock);
        const notes = collectImageNotes(rawBlock);
        const text = uniqueNonEmpty([bodyText, ...notes.captions]).join("\n");
        const image = extractImageAsset(rawBlock);
        if (!text && !image) continue;

        const metadata: Record<string, unknown> = { original_type: originalType };
        if (notes.footnotes.length > 0) {
          metadata.footnotes = notes.footnotes;
        }
        if (image) {
          const name = `${blockId}.${image.ext}`;
          metadata.image_asset = name;
          imageAssets.push({
            blockId,
            name,
            mimeType: image.mimeType,
            data: image.data,
          });
        }
        blocks.push({
          id: blockId,
          documentId: input.documentId,
          pageIndex,
          orderIndex: keptOrder,
          type,
          text,
          sectionPath,
          bbox,
          level: null,
          metadata,
        });
        keptOrder += 1;
        continue;
      }

      const text = extractBlockBody(rawBlock);
      if (!text) continue;
      blocks.push({
        id: blockId,
        documentId: input.documentId,
        pageIndex,
        orderIndex: keptOrder,
        type,
        text,
        sectionPath,
        bbox,
        level: null,
        metadata: { original_type: originalType },
      });
      keptOrder += 1;
    }
  }

  if (pages.length === 0) {
    throw new InvalidArgumentError(
      "normalizeParsed requires at least one valid page in payload.pages",
    );
  }

  const metadata: Record<string, unknown> = {};
  const schema = firstNonEmptyString(input.payload.schema, aux?.schema);
  if (schema !== undefined) metadata.schema = schema;
  const schemaVersion = firstNonEmptyString(
    input.payload.schema_version,
    input.payload.schemaVersion,
    aux?.schema_version,
    aux?.schemaVersion,
  );
  if (schemaVersion !== undefined) metadata.schemaVersion = schemaVersion;

  return {
    title: resolveTitle(firstTitleText, input.filename, input.genericTitlePrefixes ?? []),
    pages,
    blocks,
    tables,
    cells,
    imageAssets,
    metadata,
  };
}
