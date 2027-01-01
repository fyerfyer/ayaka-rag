import { describe, expect, it } from "vitest";
import { normalizeParsed } from "../../../src/ingestion/normalizer/index.js";
import {
  computeTableCellHeaderPaths,
  extractHtmlTableCaption,
  parseHtmlTable,
  parseMarkdownTable,
} from "../../../src/ingestion/tables/index.js";
import { baseInput } from "./normalizer-helpers.js";

describe("normalizeParsed", () => {
  it("infers headers for all-td HTML tables (first row, first column, merged headers)", () => {
    const simple = parseHtmlTable(
      `<table>
        <tr><td>Name</td><td>Value</td><td>Unit</td></tr>
        <tr><td>Alpha</td><td>10</td><td>mm</td></tr>
        <tr><td>Beta</td><td>20</td><td>mm</td></tr>
      </table>`,
    );
    expect(simple?.headerRows).toBe(1);
    expect(simple?.headerCols).toBe(1);

    const merged = parseHtmlTable(
      `<table>
        <tr><td rowspan="2">Metric</td><td colspan="2">Values</td></tr>
        <tr><td>FY2024</td><td>FY2025</td></tr>
        <tr><td>Revenue</td><td>100</td><td>120</td></tr>
      </table>`,
    );
    expect(merged?.headerRows).toBe(2);
    expect(merged?.headerCols).toBe(1);

    const numericFirst = parseHtmlTable(
      `<table>
        <tr><td>1990</td><td>2000</td><td>2010</td></tr>
        <tr><td>10</td><td>20</td><td>30</td></tr>
        <tr><td>11</td><td>21</td><td>31</td></tr>
      </table>`,
    );
    expect(numericFirst?.headerRows).toBe(0);
    expect(numericFirst?.headerCols).toBe(0);

    const cjkUnitFirst = parseHtmlTable(
      `<table>
        <tr><td>2020年</td><td>2021年</td></tr>
        <tr><td>10万元</td><td>20万元</td></tr>
        <tr><td>30万元</td><td>40万元</td></tr>
      </table>`,
    );
    expect(cjkUnitFirst?.headerRows).toBe(0);
    expect(cjkUnitFirst?.headerCols).toBe(0);

    const yearGrouped = parseHtmlTable(
      `<table>
        <tr><td colspan="2">2024</td><td colspan="2">2025</td></tr>
        <tr><td>Q1</td><td>Q2</td><td>Q1</td><td>Q2</td></tr>
        <tr><td>10</td><td>20</td><td>30</td><td>40</td></tr>
      </table>`,
    );
    expect(yearGrouped?.headerRows).toBe(2);
    expect(yearGrouped?.headerCols).toBe(0);

    const mixedYearHeader = parseHtmlTable(
      `<table>
        <tr><td>Item</td><td>2024</td><td>2025</td></tr>
        <tr><td>Alpha</td><td>10</td><td>20</td></tr>
        <tr><td>Beta</td><td>30</td><td>40</td></tr>
      </table>`,
    );
    expect(mixedYearHeader?.headerRows).toBe(1);
    expect(mixedYearHeader?.headerCols).toBe(1);

    const spanDataRows = parseHtmlTable(
      `<table>
        <tr><td rowspan="2">Group</td><td colspan="2">Metric</td></tr>
        <tr><td>Alpha</td><td>Beta</td></tr>
        <tr><td rowspan="2">1</td><td>10.0</td><td>12.0</td></tr>
        <tr><td>20.0</td><td>24.0</td></tr>
      </table>`,
    );
    expect(spanDataRows?.headerRows).toBe(2);

    const theadCells = parseHtmlTable(
      `<table>
        <thead><tr><td>Name</td><td>Value</td></tr></thead>
        <tbody><tr><td>Alpha</td><td>10</td></tr></tbody>
      </table>`,
    );
    expect(theadCells?.headerRows).toBe(1);
    expect(theadCells?.headerCols).toBe(0);

    const normalized = normalizeParsed(
      baseInput({
        pages: [
          {
            page_idx: 0,
            blocks: [
              {
                type: "table",
                content:
                  "<table><tr><td>Name</td><td>Value</td></tr><tr><td>Alpha</td><td>10</td></tr></table>",
              },
            ],
          },
        ],
      }),
    );
    const alpha = normalized.cells.find((cell) => cell.text === "Alpha");
    const value = normalized.cells.find((cell) => cell.text === "10");
    expect(alpha?.isHeader).toBe(true);
    expect(alpha?.rowHeaderPath).toEqual([]);
    expect(value?.colHeaderPath).toEqual(["Value"]);
    expect(value?.rowHeaderPath).toEqual(["Alpha"]);
  });

  it("extends partial explicit headers with a sub-header row and combines paths", () => {
    const grid = parseHtmlTable(`<table>
      <thead>
        <tr>
          <th></th><th>Group A</th><th></th><th>Group B</th><th></th>
          <th>Group C</th><th>Group D</th><th></th><th></th><th></th><th></th>
        </tr>
      </thead>
      <tbody>
        <tr>
          <td>ID</td><td>Metric</td><td>Description</td><td>Score</td><td>Notes</td>
          <td>Value</td><td>1</td><td>2</td><td>3</td><td>4</td><td>5</td>
        </tr>
        <tr>
          <td>1</td><td>+2</td><td>Alpha</td><td>2</td><td>3</td><td>4</td>
          <td>2</td><td>—</td><td>—</td><td>—</td><td>—</td>
        </tr>
        <tr>
          <td>2</td><td>+2</td><td>Beta</td><td>2</td><td>3</td><td>5</td>
          <td>3</td><td>—</td><td>—</td><td>—</td><td>—</td>
        </tr>
      </tbody>
    </table>`);
    if (grid === null) throw new Error("expected table");
    expect(grid.headerRows).toBe(2);
    expect(grid.headerCols).toBe(0);
    const paths = computeTableCellHeaderPaths(grid);
    const dataLevel = paths.find((path) => path.rowIndex === 2 && path.colIndex === 0);
    const dataBonus = paths.find((path) => path.rowIndex === 2 && path.colIndex === 1);
    const dataFeatures = paths.find((path) => path.rowIndex === 2 && path.colIndex === 2);
    const dataSlot1 = paths.find((path) => path.rowIndex === 2 && path.colIndex === 6);
    const dataSlot2 = paths.find((path) => path.rowIndex === 2 && path.colIndex === 7);
    expect(dataLevel?.colHeaderPath).toEqual(["ID"]);
    expect(dataBonus?.colHeaderPath).toEqual(["Group A", "Metric"]);
    expect(dataFeatures?.colHeaderPath).toEqual(["Description"]);
    expect(dataSlot1?.colHeaderPath).toEqual(["Group D", "1"]);
    expect(dataSlot2?.colHeaderPath).toEqual(["2"]);

    const multiRowWithEmptySubheader = parseHtmlTable(`<table>
      <thead>
        <tr><th>Pace</th><th>Distance Traveled Per ...</th><th></th><th></th></tr>
      </thead>
      <tbody>
        <tr><td></td><td>Minute</td><td>Hour</td><td>Day</td></tr>
        <tr><td>Fast</td><td>400 feet</td><td>4 miles</td><td>30 miles</td></tr>
        <tr><td>Normal</td><td>300 feet</td><td>3 miles</td><td>24 miles</td></tr>
      </tbody>
    </table>`);
    if (multiRowWithEmptySubheader === null) throw new Error("expected table");
    expect(multiRowWithEmptySubheader.headerRows).toBe(2);
    const pacePaths = computeTableCellHeaderPaths(multiRowWithEmptySubheader);
    expect(
      pacePaths.find((path) => path.rowIndex === 2 && path.colIndex === 0)?.colHeaderPath,
    ).toEqual(["Pace"]);
    expect(
      pacePaths.find((path) => path.rowIndex === 2 && path.colIndex === 1)?.colHeaderPath,
    ).toEqual(["Distance Traveled Per ...", "Minute"]);
    expect(
      pacePaths.find((path) => path.rowIndex === 2 && path.colIndex === 2)?.colHeaderPath,
    ).toEqual(["Hour"]);
  });

  it("handles empty explicit headers and sparse title rows without phantom headers", () => {
    const allEmpty = parseHtmlTable(`<table>
      <thead><tr><th></th><th></th></tr></thead>
      <tbody>
        <tr><td>Burning</td><td>Falling</td></tr>
        <tr><td>Dehydration</td><td>Malnutrition</td></tr>
        <tr><td></td><td>Suffocation</td></tr>
      </tbody>
    </table>`);
    if (allEmpty === null) throw new Error("expected table");
    expect(allEmpty.headerRows).toBe(0);
    expect(allEmpty.headerCols).toBe(0);
    expect(allEmpty.cells.filter((cell) => cell.text === "").every((cell) => !cell.isHeader)).toBe(
      true,
    );

    const keyValue = parseHtmlTable(`<table>
      <thead><tr><th></th><th></th></tr></thead>
      <tbody>
        <tr><td>Primary Field</td><td>Option A or Option B</td></tr>
        <tr><td>Range Limit</td><td>D10 per item level</td></tr>
        <tr><td>Access Rules</td><td>Choose 2: Alpha, Beta, Gamma, Delta, Epsilon, Zeta, Eta, Theta, Iota, or Kappa</td></tr>
      </tbody>
    </table>`);
    if (keyValue === null) throw new Error("expected table");
    expect(keyValue.headerRows).toBe(0);
    expect(keyValue.headerCols).toBe(1);

    const sparseTitle = parseHtmlTable(`<table>
      <thead><tr><th>Core Settings</th><th></th></tr></thead>
      <tbody>
        <tr><td><strong>Primary Field</strong></td><td>Default</td></tr>
        <tr><td><strong>Range Limit</strong></td><td>D8 per item level</td></tr>
        <tr><td><strong>Access Rules</strong></td><td>Level and Role</td></tr>
        <tr><td><strong>Advanced Options</strong></td><td>Choose 2: Alpha, Beta, Gamma, Delta, or Epsilon</td></tr>
      </tbody>
    </table>`);
    if (sparseTitle === null) throw new Error("expected table");
    expect(sparseTitle.headerRows).toBe(1);
    expect(sparseTitle.headerCols).toBe(1);
    expect(
      sparseTitle.cells.find((cell) => cell.rowIndex === 1 && cell.colIndex === 0)?.isHeader,
    ).toBe(true);
  });

  it("does not promote the first data row for an empty header corner with a row header", () => {
    const rows = [
      ["Alpha", "10"],
      ["Beta", "20"],
      ["FY2024", "100"],
    ];
    const explicit = parseHtmlTable(`<table>
      <thead><tr><th></th><th>Score</th></tr></thead>
      <tbody>${rows.map(([name, value]) => `<tr><td>${name}</td><td>${value}</td></tr>`).join("")}</tbody>
    </table>`);
    const allTd = parseHtmlTable(`<table>
      <tr><td></td><td>Score</td></tr>
      ${rows.map(([name, value]) => `<tr><td>${name}</td><td>${value}</td></tr>`).join("")}
    </table>`);
    const markdown = parseMarkdownTable(
      `| | Score |\n| --- | --- |\n${rows.map(([name, value]) => `| ${name} | ${value} |`).join("\n")}\n`,
    );
    for (const grid of [explicit, allTd, markdown]) {
      if (grid === null) throw new Error("expected table");
      expect(grid.headerRows).toBe(1);
      expect(grid.headerCols).toBe(1);
      const paths = computeTableCellHeaderPaths(grid);
      const firstDataLabel = paths.find((path) => path.rowIndex === 1 && path.colIndex === 0);
      const firstDataValue = paths.find((path) => path.rowIndex === 1 && path.colIndex === 1);
      expect(firstDataLabel?.isHeader).toBe(true);
      expect(firstDataValue?.isHeader).toBe(false);
      expect(firstDataValue?.colHeaderPath).toEqual(["Score"]);
      expect(firstDataValue?.rowHeaderPath).toEqual(["Alpha"]);
    }
  });

  it("does not promote key-value numeric rows under a sparse single-title header", () => {
    const rows = [
      ["HP", "10"],
      ["AC", "15"],
      ["Speed", "30"],
    ];
    const explicit = parseHtmlTable(`<table>
      <thead><tr><th>Combat Stats</th><th></th></tr></thead>
      <tbody>${rows.map(([name, value]) => `<tr><td>${name}</td><td>${value}</td></tr>`).join("")}</tbody>
    </table>`);
    const allTd = parseHtmlTable(`<table>
      <tr><td>Combat Stats</td><td></td></tr>
      ${rows.map(([name, value]) => `<tr><td>${name}</td><td>${value}</td></tr>`).join("")}
    </table>`);
    const markdown = parseMarkdownTable(
      `| Combat Stats | |\n| --- | --- |\n${rows.map(([name, value]) => `| ${name} | ${value} |`).join("\n")}\n`,
    );
    for (const grid of [explicit, allTd, markdown]) {
      if (grid === null) throw new Error("expected table");
      expect(grid.headerRows).toBe(1);
      expect(grid.headerCols).toBe(1);
      const paths = computeTableCellHeaderPaths(grid);
      const firstDataLabel = paths.find((path) => path.rowIndex === 1 && path.colIndex === 0);
      const firstDataValue = paths.find((path) => path.rowIndex === 1 && path.colIndex === 1);
      expect(firstDataLabel?.isHeader).toBe(true);
      expect(firstDataValue?.isHeader).toBe(false);
      expect(firstDataValue?.rowHeaderPath).toEqual(["HP"]);
    }

    const labelFirst = parseHtmlTable(`<table>
      <thead><tr><th>Traits</th><th></th></tr></thead>
      <tbody>
        <tr><td>Primary Field</td><td>Default</td></tr>
        <tr><td>Count</td><td>15</td></tr>
        <tr><td>Limit</td><td>20</td></tr>
      </tbody>
    </table>`);
    if (labelFirst === null) throw new Error("expected table");
    expect(labelFirst.headerRows).toBe(1);
    expect(labelFirst.headerCols).toBe(1);
    expect(
      labelFirst.cells.find((cell) => cell.rowIndex === 1 && cell.colIndex === 1)?.isHeader,
    ).toBe(false);

    const threeColumnSparse = parseHtmlTable(`<table>
      <thead><tr><th>Combat Stats</th><th></th><th></th></tr></thead>
      <tbody>
        <tr><td>HP</td><td>10</td><td>5</td></tr>
        <tr><td>AC</td><td>15</td><td>2</td></tr>
        <tr><td>Speed</td><td>30</td><td>6</td></tr>
      </tbody>
    </table>`);
    if (threeColumnSparse === null) throw new Error("expected table");
    expect(threeColumnSparse.headerRows).toBe(1);
    expect(threeColumnSparse.headerCols).toBe(1);
    expect(
      threeColumnSparse.cells.find((cell) => cell.rowIndex === 1 && cell.colIndex === 1)?.isHeader,
    ).toBe(false);
  });

  it("extracts HTML table captions and merges them with structured captions", () => {
    expect(
      extractHtmlTableCaption(
        "<table><caption>  Quarterly   results </caption><tr><td>x</td></tr></table>",
      ),
    ).toBe("Quarterly results");
    expect(extractHtmlTableCaption("<table><tr><td>x</td></tr></table>")).toBe("");

    const payload = {
      pages: [
        {
          page_idx: 0,
          blocks: [
            {
              type: "table",
              table_caption: ["Structured caption"],
              content:
                "<table><caption>HTML caption</caption><tr><th>A</th><th>B</th></tr><tr><td>1</td><td>2</td></tr></table>",
            },
            {
              type: "table",
              content:
                "<table><caption>Only HTML caption</caption><tr><th>X</th><th>Y</th></tr><tr><td>3</td><td>4</td></tr></table>",
            },
            {
              type: "table",
              table_caption: ["Same caption"],
              content:
                "<table><caption>Same caption</caption><tr><th>P</th><th>Q</th></tr><tr><td>5</td><td>6</td></tr></table>",
            },
          ],
        },
      ],
    };
    const doc = normalizeParsed(baseInput(payload));
    expect(doc.tables).toHaveLength(3);
    expect(doc.tables[0]?.caption).toBe("Structured caption\nHTML caption");
    expect(doc.tables[1]?.caption).toBe("Only HTML caption");
    expect(doc.tables[2]?.caption).toBe("Same caption");
  });
});
