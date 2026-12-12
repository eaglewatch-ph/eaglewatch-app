// Shared table style constants for the hand-rolled admin tables (Expiring files, Accessibility -> Overdue).
// The header recipe is the one StatusSection uses for its column headers.

export const TABLE_TH = 'px-3 py-2 text-xs uppercase font-semibold tracking-wide text-gray-500'
export const TABLE_TD = 'px-3 py-2'
/** Numeric cells and their headers. */
export const TABLE_NUM = 'text-right tabular-nums'

/** Rows-per-page choices every pager in these tables offers; a table that also offers "All" appends it as an extra last option. */
export const TABLE_PER_PAGE_OPTIONS = [10, 15, 25, 50, 100]
export const DEFAULT_TABLE_PER_PAGE = 15
/** One remembered page size for the All records and LESP License tables (they share the options and both write `per_page` to the URL). */
export const EF_TABLE_PER_PAGE_KEY = 'ef.table.perPage'
