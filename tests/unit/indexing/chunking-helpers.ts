import type { Block } from "../../../src/adapters.js";

export const documentId = "doc-0123456789abcdef";

export interface BlockSpec {
  id?: string;
  pageIndex?: number;
  orderIndex?: number;
  type?: string;
  text: string;
  sectionPath?: string[];
}

export function block(spec: BlockSpec): Block {
  const pageIndex = spec.pageIndex ?? 1;
  const orderIndex = spec.orderIndex ?? 0;
  return {
    id: spec.id ?? `block-${pageIndex}-${orderIndex}`,
    documentId,
    pageIndex,
    orderIndex,
    type: spec.type ?? "text",
    text: spec.text,
    sectionPath: spec.sectionPath ?? ["Section"],
    bbox: null,
    level: null,
    metadata: {},
  };
}
