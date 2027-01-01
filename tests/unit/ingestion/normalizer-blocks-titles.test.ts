import { describe, expect, it } from "vitest";
import { makeFigureId } from "../../../src/domain/ids.js";
import { normalizeParsed } from "../../../src/ingestion/normalizer/index.js";
import { baseInput, documentId } from "./normalizer-helpers.js";

describe("normalizeParsed", () => {
  it("maps block types, extracts text shapes, updates the section stack, and keeps unknown types", () => {
    const payload = {
      pages: [
        {
          page_idx: 0,
          blocks: [
            { type: "doc_title", content: "Doc", bbox: [0, 0, 1, 1] },
            { type: "paragraph_title", level: 3, content: "Deep" },
            { type: "paragraph_title", level: 2, content: "Mid" },
            { type: "paragraph_title", content: "Sub" },
            { type: "text", content: "Body" },
            { type: "custom_widget", content: "Unknown" },
            {
              type: "text",
              content: [
                { content: "A" },
                { hyperlink: { content: "Link" } },
                { hyperlink: { url: "https://example.com" } },
              ],
            },
            { type: "list_item", content: 42 },
            { type: "doc_title", content: "Next" },
            { type: "paragraph_title", content: "" },
            { type: "text", content: "   " },
            { type: "formula", content: "E = mc^2" },
            { type: "equation", content: "a + b" },
            { type: "interline_equation", content: "x^2" },
            { type: "image", content: "", captions: [{ content: "Figure caption" }] },
            { type: "figure", content: "desc", image_caption: ["cap"] },
            { type: "aside_text", content: "Aside" },
            { type: "page_header", content: "Header" },
            { type: "page_footer", content: "Footer" },
            { type: "page_number", content: "7" },
            { type: "footnote", content: "Note" },
            { type: "code", content: "const x = 1;" },
            { type: "text", content: { content: "0" }, bbox: ["bad", 1, 2, 3] },
            { type: "text", content: 0, bbox: [1, 2, 3] },
          ],
        },
      ],
    };
    const doc = normalizeParsed(baseInput(payload));

    expect(doc.title).toBe("Doc");
    expect(doc.blocks.map((block) => block.type)).toEqual([
      "title",
      "heading",
      "heading",
      "heading",
      "text",
      "custom_widget",
      "text",
      "list",
      "title",
      "formula",
      "formula",
      "formula",
      "image",
      "image",
      "aside",
      "aside",
      "aside",
      "page_number",
      "footnote",
      "code",
      "text",
      "text",
    ]);

    const paths = doc.blocks.map((block) => block.sectionPath);
    expect(paths[0]).toEqual(["Doc"]);
    expect(paths[1]).toEqual(["Doc", "Deep"]);
    expect(paths[2]).toEqual(["Doc", "Mid"]);
    expect(paths[3]).toEqual(["Doc", "Sub"]);
    expect(paths[4]).toEqual(["Doc", "Sub"]);
    expect(paths[5]).toEqual(["Doc", "Sub"]);
    expect(paths[8]).toEqual(["Next"]);
    expect(paths[9]).toEqual(["Next"]);

    expect(doc.blocks[5]?.metadata.original_type).toBe("custom_widget");
    expect(doc.blocks[6]?.text).toBe("A\nLink\nhttps://example.com");
    expect(doc.blocks[7]?.text).toBe("42");
    expect(doc.blocks[8]?.level).toBe(1);
    expect(doc.blocks[12]?.text).toBe("Figure caption");
    expect(doc.blocks[12]?.metadata.figureId).toBe(makeFigureId(documentId, 1, 12));
    expect(doc.blocks[13]?.text).toBe("desc\ncap");
    expect(doc.blocks[13]?.metadata.original_type).toBe("figure");
    expect(doc.blocks[13]?.metadata.figureId).toBe(makeFigureId(documentId, 1, 13));
    expect(doc.blocks[17]?.text).toBe("7");
    expect(doc.blocks[20]?.text).toBe("0");
    expect(doc.blocks[20]?.bbox).toBeNull();
    expect(doc.blocks[21]?.text).toBe("0");
    expect(doc.blocks[21]?.bbox).toBeNull();
    expect(doc.blocks[0]?.bbox).toEqual([0, 0, 1, 1]);
  });

  it("falls back to the filename stem for missing, empty, or generic titles", () => {
    const withTitle = (content: string) => ({
      pages: [{ page_idx: 0, blocks: [{ type: "doc_title", content }] }],
    });

    expect(
      normalizeParsed(
        baseInput(withTitle("Table of Contents"), {
          filename: "report.final.pdf",
          genericTitlePrefixes: ["table of contents"],
        }),
      ).title,
    ).toBe("report.final");

    expect(
      normalizeParsed(
        baseInput(withTitle("TABLE OF CONTENTS 2025"), {
          filename: "annual.pdf",
          genericTitlePrefixes: ["table of contents"],
        }),
      ).title,
    ).toBe("annual");

    expect(
      normalizeParsed(
        baseInput(withTitle("Specific Title"), {
          filename: "annual.pdf",
          genericTitlePrefixes: ["table of contents"],
        }),
      ).title,
    ).toBe("Specific Title");

    expect(
      normalizeParsed(
        baseInput(
          { pages: [{ page_idx: 0, blocks: [{ type: "text", content: "x" }] }] },
          {
            filename: "notes",
          },
        ),
      ).title,
    ).toBe("notes");

    // Empty title blocks are skipped; the next concrete title is used.
    expect(
      normalizeParsed(
        baseInput(
          {
            pages: [
              {
                page_idx: 0,
                blocks: [
                  { type: "doc_title", content: "" },
                  { type: "doc_title", content: "Later Title" },
                ],
              },
            ],
          },
          { filename: "fallback.pdf" },
        ),
      ).title,
    ).toBe("Later Title");
  });

  it("skips generic and repeated-header titles and keeps them out of section paths", () => {
    const payload = {
      pages: [
        {
          page_idx: 0,
          blocks: [
            { type: "page_header", content: "ACME Confidential" },
            { type: "doc_title", content: "ACME Confidential" },
            { type: "doc_title", content: "YD/T 908-2020 光缆型号命名方法" },
            { type: "text", content: "Body text" },
          ],
        },
        {
          page_idx: 1,
          blocks: [{ type: "page_header", content: "ACME Confidential" }],
        },
      ],
    };
    const doc = normalizeParsed(
      baseInput(payload, {
        filename: "scan.pdf",
        genericTitlePrefixes: ["中华人民共和国"],
      }),
    );
    expect(doc.title).toBe("YD/T 908-2020 光缆型号命名方法");
    const body = doc.blocks.find((block) => block.text === "Body text");
    expect(body?.sectionPath).toEqual(["YD/T 908-2020 光缆型号命名方法"]);

    const prefixed = normalizeParsed(
      baseInput(
        {
          pages: [
            {
              page_idx: 0,
              blocks: [
                { type: "doc_title", content: "中华人民共和国通信行业标准" },
                { type: "doc_title", content: "YD/T 1258.3-2009 室内光缆" },
              ],
            },
          ],
        },
        { filename: "scan.pdf", genericTitlePrefixes: ["中华人民共和国"] },
      ),
    );
    expect(prefixed.title).toBe("YD/T 1258.3-2009 室内光缆");

    const combined = normalizeParsed(
      baseInput(
        {
          pages: [
            {
              page_idx: 0,
              blocks: [
                { type: "doc_title", content: "中华人民共和国通信行业标准" },
                { type: "doc_title", content: "YD/T 908-2020" },
                { type: "doc_title", content: "光缆型号命名方法" },
              ],
            },
          ],
        },
        { filename: "scan.pdf", genericTitlePrefixes: ["中华人民共和国"] },
      ),
    );
    expect(combined.title).toBe("YD/T 908-2020 光缆型号命名方法");

    for (const candidates of [
      ["Installation Guide", "Part 1"],
      ["Annual Report", "Appendix A1"],
      ["Section 2", "Table 1"],
    ]) {
      const doc = normalizeParsed(
        baseInput(
          {
            pages: [
              {
                page_idx: 0,
                blocks: candidates.map((content) => ({ type: "doc_title", content })),
              },
            ],
          },
          { filename: "fallback.pdf" },
        ),
      );
      expect(doc.title).toBe(candidates[0]);
    }
  });
});
