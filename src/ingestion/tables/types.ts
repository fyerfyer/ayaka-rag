export interface ParsedTableGridCell {
  rowIndex: number;
  colIndex: number;
  rowSpan: number;
  colSpan: number;
  text: string;
  isHeader: boolean;
  explicitHeader: boolean;
}

export interface ParsedTableGrid {
  rows: ParsedTableGridCell[][];
  cells: ParsedTableGridCell[];
  nRows: number;
  nCols: number;
  headerRows: number;
  headerCols: number;
}

export interface TableCellHeaderPaths {
  rowIndex: number;
  colIndex: number;
  isHeader: boolean;
  rowHeaderPath: string[];
  colHeaderPath: string[];
}
