// lib/ui/page-numbers.ts
// The page buttons a pager shows: every page up to 7, else always 7 slots (first, last, the current page with a neighbour either side,
// '…' for the gaps), so the control does not change width as you page. Pure, 1-based.

export type PageNumberItem = number | 'ellipsis-start' | 'ellipsis-end'

export function pageNumberItems(page: number, pageCount: number): PageNumberItem[] {
  if (pageCount <= 7) return Array.from({ length: Math.max(pageCount, 0) }, (_, i) => i + 1)
  const p = Math.min(Math.max(page, 1), pageCount)
  if (p <= 4) return [1, 2, 3, 4, 5, 'ellipsis-end', pageCount]
  if (p >= pageCount - 3) return [1, 'ellipsis-start', pageCount - 4, pageCount - 3, pageCount - 2, pageCount - 1, pageCount]
  return [1, 'ellipsis-start', p - 1, p, p + 1, 'ellipsis-end', pageCount]
}
