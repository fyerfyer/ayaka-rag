export function pageRange(pageStart: number, pageEnd: number): number[] {
  if (pageEnd < pageStart) return [];
  const pages: number[] = [];
  for (let page = pageStart; page <= pageEnd; page += 1) {
    pages.push(page);
  }
  return pages;
}
