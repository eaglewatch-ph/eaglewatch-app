import type { EmployeeRow } from './employee-config'

export type ListSection = {
  sectionId: string
  rows: EmployeeRow[]
  totalRows: number
  page: number
  /** The section's read failed: the table shows "couldn't load", never an empty "no employees match". */
  loadFailed?: boolean
}

/** Shapes one section from its rows read and head-count read. Either read failing, or a missing exact count, fails the section: an empty table with "0" would read as "no employees match". */
export function sectionFromReads<R>(
  sectionId: string,
  page: number,
  rowsRead: { data: R[] | null; error?: unknown },
  countRead: { count: number | null; error?: unknown },
  toRow: (r: R) => EmployeeRow,
): ListSection {
  if (rowsRead.error || countRead.error || countRead.count == null) return { sectionId, rows: [], totalRows: 0, page, loadFailed: true }
  return { sectionId, rows: (rowsRead.data ?? []).map(toRow), totalRows: countRead.count, page }
}

/** Every section marked failed (a cohort facet whose loader failed): fail closed, never over-inclusive, and never a silent empty list. */
export function failAllSections(sections: ListSection[]): ListSection[] {
  return sections.map((s) => ({ ...s, rows: [], totalRows: 0, loadFailed: true }))
}
