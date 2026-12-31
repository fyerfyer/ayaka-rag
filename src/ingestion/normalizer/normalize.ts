import { InvalidArgumentError } from "../../errors.js";
import {
  type Block,
  type ImageAsset,
  makeBlockId,
  makeFigureId,
  makeTableCellId,
  makeTableId,
  type Page,
  type Table,
  type TableCell,
} from "../../models.js";
import { computeTableCellHeaderPaths } from "../tables/index.js";
import { extractImageAsset } from "./images.js";
import { gridToText, resolveTable } from "./tables.js";
import {
  collectAuxTableBlocks,
  collectImageNotes,
  collectPageSizes,
  collectTableNotes,
  extractBlockBody,
  firstNonEmptyString,
  isRecord,
  mapBlockType,
  normalizeTitleKey,
  readBbox,
  readLevel,
  readPageIndex,
  resolveTitle,
  uniqueNonEmpty,
} from "./text.js";
import type { NormalizedDocument, NormalizeParsedInput } from "./types.js";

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

  const titleCandidates: string[] = [];
  const asidePages = new Map<string, Set<number>>();
  for (let pageOrdinal = 0; pageOrdinal < rawPages.length; pageOrdinal += 1) {
    const rawPage = rawPages[pageOrdinal];
    if (!isRecord(rawPage)) continue;
    const rawBlocks = Array.isArray(rawPage.blocks) ? rawPage.blocks : [];
    for (const rawBlock of rawBlocks) {
      if (!isRecord(rawBlock) || typeof rawBlock.type !== "string") continue;
      const type = mapBlockType(rawBlock.type);
      if (type === "title") {
        const candidate = extractBlockBody(rawBlock).trim();
        if (candidate) titleCandidates.push(candidate);
      } else if (type === "aside") {
        const asideText = extractBlockBody(rawBlock).trim();
        if (!asideText) continue;
        const key = normalizeTitleKey(asideText);
        const pagesForText = asidePages.get(key) ?? new Set<number>();
        pagesForText.add(pageOrdinal);
        asidePages.set(key, pagesForText);
      }
    }
  }
  const repeatedTexts = new Set<string>();
  for (const [key, pageSet] of asidePages) {
    if (pageSet.size >= 2) {
      repeatedTexts.add(key);
      repeatedTexts.add(key.replace(/\s+/g, ""));
    }
  }
  const genericTitlePrefixes = input.genericTitlePrefixes ?? [];
  const resolvedTitle = resolveTitle(
    titleCandidates,
    input.filename,
    genericTitlePrefixes,
    repeatedTexts,
  );
  const genericTitleKeys = new Set<string>();
  for (const candidate of titleCandidates) {
    const key = normalizeTitleKey(candidate);
    const compact = key.replace(/\s+/g, "");
    const genericPrefix = genericTitlePrefixes.some((prefix) => {
      const normalizedPrefix = normalizeTitleKey(prefix);
      if (normalizedPrefix.length === 0) return false;
      return (
        key.startsWith(normalizedPrefix) || compact.startsWith(normalizedPrefix.replace(/\s+/g, ""))
      );
    });
    if (genericPrefix || repeatedTexts.has(key) || repeatedTexts.has(compact)) {
      genericTitleKeys.add(key);
    }
  }

  const pages: Page[] = [];
  const blocks: Block[] = [];
  const tables: Table[] = [];
  const cells: TableCell[] = [];
  const imageAssets: ImageAsset[] = [];
  const sectionStack: Array<{ level: number; text: string }> = [];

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
        if (!headingText) continue;
        const isIgnoredTitle =
          type === "title" && genericTitleKeys.has(normalizeTitleKey(headingText));
        if (isIgnoredTitle) {
          blocks.push({
            id: blockId,
            documentId: input.documentId,
            pageIndex,
            orderIndex: keptOrder,
            type,
            text: headingText,
            sectionPath: sectionStack.map((entry) => entry.text),
            bbox,
            level: readLevel(rawBlock.level, 1),
            metadata: { original_type: originalType },
          });
          keptOrder += 1;
          continue;
        }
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
        const { grid, html, markdown, caption: htmlCaption } = resolveTable(rawBlock, auxTable);
        const notes = collectTableNotes(rawBlock, auxTable);
        const captions = uniqueNonEmpty([...notes.captions, htmlCaption]);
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
            caption: captions.join("\n"),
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
          const headerPaths = new Map(
            computeTableCellHeaderPaths(grid).map((info) => [
              `${info.rowIndex}:${info.colIndex}`,
              info,
            ]),
          );
          for (const cell of grid.cells) {
            const headerInfo = headerPaths.get(`${cell.rowIndex}:${cell.colIndex}`);
            cells.push({
              id: makeTableCellId(tableId, cell.rowIndex, cell.colIndex),
              tableId,
              documentId: input.documentId,
              rowIndex: cell.rowIndex,
              colIndex: cell.colIndex,
              rowSpan: cell.rowSpan,
              colSpan: cell.colSpan,
              text: cell.text,
              isHeader: headerInfo?.isHeader ?? cell.isHeader,
              rowHeaderPath: headerInfo ? [...headerInfo.rowHeaderPath] : [],
              colHeaderPath: headerInfo ? [...headerInfo.colHeaderPath] : [],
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

        const metadata: Record<string, unknown> = {
          original_type: originalType,
          figureId: makeFigureId(input.documentId, pageIndex, keptOrder),
        };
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
    title: resolvedTitle,
    pages,
    blocks,
    tables,
    cells,
    imageAssets,
    metadata,
  };
}
