// lib/dashboard/fetch-keyset-rows.ts
// Read a bounded, newest-first (or oldest-first) window of a query that can exceed PostgREST's 1,000-row response cap,
// paging by KEYSET instead of OFFSET. For the CSV exports that stopped at 1,000 rows (hard-rules h18) and whose tables
// grow live (audit log, notifications, email log, leads): an OFFSET page shifts by one for every row that commits at the
// top mid-export, so a row comes back twice. Each keyset page asks only for rows strictly after the last row read, so,
// for a sort key that does not change during the export (a creation time, an id), a row can never repeat and a row
// already present is never skipped. A key that can be rewritten mid-export (a date an open case can be corrected to)
// can still repeat or skip a row: page such a read by id alone (`sort: null`) and sort the collected rows in memory. `fetchAllRows` (OFFSET) stays the right helper for
// readers that need EVERY row and can tolerate that drift.
//
// The query is read in the TOTAL order (sort column, then a unique tiebreak) — the cursor is only correct in that order,
// so this helper sets the ordering itself; the caller's `buildQuery` must NOT order or limit.
//
// Reads maxRows + 1 rows (one probe row past the cap): that is what tells "exactly the cap" from "more rows exist".
// `rows` never holds more than maxRows; `truncated` is true only when the probe row existed.

/** Rows per request: PostgREST's max_rows (supabase/config.toml). A larger ask would be answered with 1,000 and read as an exhausted result. */
const PAGE_SIZE = 1000

export type KeysetSort = {
  column: string
  ascending: boolean
  /** The column can be NULL. Rows then sort NULLS LAST ascending / NULLS FIRST descending (Postgres' own default, so
   *  the order is the one a plain `.order()` gave) and the cursor gets an arm for the null group. */
  nullable?: boolean
}

export type FetchKeysetRowsOptions = {
  /** The caller's sort. `null` pages by the tiebreak column alone (a read that never had a meaningful order). */
  sort: KeysetSort | null
  /** Unique column ordered after `sort`. Defaults to `'id'`. Must be selected by `buildQuery`, as must `sort.column`. */
  tiebreak?: string
  /** Direction of the tiebreak. Defaults to the sort direction (ascending when there is no sort). */
  tiebreakAscending?: boolean
  /** Rows to return at most. */
  maxRows: number
}

/** One PostgREST filter value, quoted so a "+" offset or a "," in a raw value survives the .or() grammar. */
const quoted = (v: unknown) => `"${String(v).replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`

/** The `.or()` expression selecting rows strictly after `last` in the total order. */
export function keysetAfterExpr(
  last: Record<string, unknown>,
  sort: KeysetSort | null,
  tiebreak: string,
  tiebreakAscending: boolean,
): string {
  const tieOp = tiebreakAscending ? 'gt' : 'lt'
  const tieArm = (prefix: string) => `${prefix},${tiebreak}.${tieOp}.${quoted(last[tiebreak])}`
  if (!sort) return `${tiebreak}.${tieOp}.${quoted(last[tiebreak])}`
  const col = sort.column
  const v = last[col]
  const sortOp = sort.ascending ? 'gt' : 'lt'
  if (v === null || v === undefined) {
    // The cursor sits inside the null group: the rest of the group by tiebreak, plus whatever sorts after the nulls.
    const arms = [`and(${tieArm(`${col}.is.null`)})`]
    if (!sort.ascending) arms.push(`${col}.not.is.null`) // nulls come first descending, so every non-null row is after
    return arms.join(',')
  }
  const arms = [`${col}.${sortOp}.${quoted(v)}`, `and(${tieArm(`${col}.eq.${quoted(v)}`)})`]
  if (sort.nullable && sort.ascending) arms.push(`${col}.is.null`) // nulls sort last ascending, so they are all after
  return arms.join(',')
}

export async function fetchKeysetRows<T extends Record<string, unknown>>(
  // A FRESH filtered, selected query per call (builders are single-use). It must not order or limit.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  buildQuery: () => any,
  opts: FetchKeysetRowsOptions,
): Promise<{ rows: T[]; truncated: boolean }> {
  const { sort, maxRows } = opts
  const tiebreak = opts.tiebreak ?? 'id'
  const tiebreakAscending = opts.tiebreakAscending ?? sort?.ascending ?? true
  const want = maxRows + 1

  const out: T[] = []
  let last: T | null = null
  while (out.length < want) {
    const n = Math.min(PAGE_SIZE, want - out.length)
    let q = buildQuery()
    if (last) q = q.or(keysetAfterExpr(last, sort, tiebreak, tiebreakAscending))
    if (sort) {
      q = q.order(sort.column, sort.nullable ? { ascending: sort.ascending, nullsFirst: !sort.ascending } : { ascending: sort.ascending })
    }
    const { data, error, status } = await q.order(tiebreak, { ascending: tiebreakAscending }).limit(n)
    if (error) throw new Error(error.message || 'read failed')
    // supabase-js resolves a network failure as { data: null, error: null, status: 0 }: a failed read, not an empty page.
    if (status === 0) throw new Error('Request never reached the server')
    const batch = (data ?? []) as T[]
    out.push(...batch)
    if (batch.length < n) break // exhausted the result set
    last = batch[batch.length - 1]
  }
  const truncated = out.length > maxRows
  return { rows: truncated ? out.slice(0, maxRows) : out, truncated }
}

/** In-memory order for a read paged by id alone: `column` ascending with NULLs last, then `id` ascending — the order the AWOL exports'
 *  `.order('last_duty_date', asc)` + id tiebreak gave when they paged on that date. Dates are ISO text, so a string compare orders them. */
export function sortByColumnNullsLastThenId<T extends Record<string, unknown>>(rows: T[], column: string): T[] {
  return [...rows].sort((a, b) => {
    const av = a[column] as string | null, bv = b[column] as string | null
    if (av !== bv) {
      if (av === null || av === undefined) return 1
      if (bv === null || bv === undefined) return -1
      return av < bv ? -1 : 1
    }
    return (a.id as string) < (b.id as string) ? -1 : 1
  })
}
