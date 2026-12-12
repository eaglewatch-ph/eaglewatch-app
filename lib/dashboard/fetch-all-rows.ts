// lib/dashboard/fetch-all-rows.ts
// Page through a Supabase query in fixed chunks to fetch ALL matching rows,
// bypassing PostgREST's per-request `db-max-rows` cap (which is why the old
// export loaders stopped at .range(0, 4999) and reported "truncated").
//
// `buildQuery` must return a FRESH filtered query each call — Supabase query
// builders are thenable and single-use, so the same builder can't be re-ranged.
//
// ── Why every page is force-ordered by a UNIQUE column ──────────────────────
// Each page is a SEPARATE `LIMIT/OFFSET` query. SQL only guarantees a stable
// row order when the ORDER BY is TOTAL — i.e. no two rows compare equal. A
// caller ordering by a non-unique column (`end_date`, `created_at`, a status)
// leaves ties in undefined order, and Postgres is free to return them
// differently per query. The pages then overlap: some rows come back twice,
// others never come back at all — and the row COUNT still looks right, so
// nothing errors.
//
// This bit for real: the Experience page's exit query orders by `end_date`,
// and a one-time backfill left 4,467 episodes sharing the identical date.
// Paging it returned 5,096 rows as expected but only 4,850 distinct guards —
// 246 duplicates masking 245 silently dropped guards, which showed up as
// "4,225 exits" on a chart whose true figure was 4,470.
//
// So: `tiebreak` (default `'id'`) is appended as the LAST order key on every
// page, after whatever ordering the caller applied. The caller's sort still
// wins; the tiebreaker only decides ties, making the total order stable.
//
// Relations WITHOUT an `id` column must pass their primary key explicitly,
// e.g. `{ tiebreak: ['kpi_key', 'day'] }`. Getting this wrong is loud (the
// query 400s on the unknown column), not silent — deliberately so.

export type FetchAllRowsOptions = {
  /**
   * Unique column (or composite key) appended as the final sort key so
   * OFFSET paging is stable. Defaults to `'id'`. Pass `null` ONLY when the
   * caller's own ordering is already unique — no relation here needs that.
   */
  tiebreak?: string | string[] | null
  /**
   * Stop after collecting this many rows. Defaults to no cap (fetch everything).
   *
   * For callers that want a BOUNDED window which is nonetheless larger than
   * PostgREST's 1000-row response ceiling — "the newest 1500 events", say.
   * `.limit(1500)` cannot express that: the ceiling wins silently and you get
   * 1000. Unbounded `fetchAllRows` would express it but reads the entire table.
   * `maxRows` is the middle ground: page until the cap, then stop.
   */
  maxRows?: number
}

/** A page read failed. A real Error (stack, instanceof) that still carries PostgREST's code/details/hint, so callers
 *  that branch on `e instanceof Error` show the message and callers that read `e.code` keep working. */
export class FetchAllRowsError extends Error {
  code?: string
  details?: string
  hint?: string
  constructor(e: { message?: string; code?: string; details?: string; hint?: string }) {
    super(e.message || 'Read failed', { cause: e })
    this.name = 'FetchAllRowsError'
    this.code = e.code
    this.details = e.details
    this.hint = e.hint
  }
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export async function fetchAllRows<T>(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  buildQuery: () => any,
  pageSize = 1000,
  opts: FetchAllRowsOptions = {},
): Promise<T[]> {
  const tiebreak = opts.tiebreak === undefined ? 'id' : opts.tiebreak
  const tiebreakCols = tiebreak == null ? [] : Array.isArray(tiebreak) ? tiebreak : [tiebreak]

  const maxRows = opts.maxRows ?? Infinity

  const out: T[] = []
  for (let from = 0; from < maxRows; ) {
    // Never ask for more than the caller's remaining budget, so the last page
    // of a capped read doesn't over-fetch.
    const want = Math.min(pageSize, maxRows - from)
    let q = buildQuery()
    for (const col of tiebreakCols) q = q.order(col, { ascending: true })
    const { data, error, status } = await q.range(from, from + want - 1)
    if (error) throw new FetchAllRowsError(error)
    // supabase-js resolves a network failure as { data: null, error: null, status: 0 } on some paths: that is a failed
    // read, not an empty page. Same contract as an error: throw, never a short result.
    if (status === 0) throw new FetchAllRowsError({ message: 'Request never reached the server' })
    const batch = (data ?? []) as T[]
    out.push(...batch)
    if (batch.length < want) break // exhausted the result set
    from += want
  }
  return out
}

/** Pages fetched at once by fetchAllRowsConcurrent. */
const CONCURRENT_PAGES = 4

/**
 * fetchAllRows with the pages read in parallel waves of up to 4 instead of one after another.
 * Same contract: a FRESH query per page from `buildQuery`, the same total ORDER BY (caller order + tiebreak), the
 * same rows in the same order, throws on any page error or status 0 — never a short result. A wave is read in
 * full; rows after the first short page (necessarily empty past the end of the result set) are dropped and no
 * further wave starts. The cost is up to 3 extra, empty page reads on the last wave; use it for reads that are
 * known to span several pages, where the saved round-trips dominate.
 */
export async function fetchAllRowsConcurrent<T>(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  buildQuery: () => any,
  pageSize = 1000,
  opts: FetchAllRowsOptions = {},
): Promise<T[]> {
  const tiebreak = opts.tiebreak === undefined ? 'id' : opts.tiebreak
  const tiebreakCols = tiebreak == null ? [] : Array.isArray(tiebreak) ? tiebreak : [tiebreak]
  const maxRows = opts.maxRows ?? Infinity

  const readPage = async (from: number, want: number): Promise<T[]> => {
    let q = buildQuery()
    for (const col of tiebreakCols) q = q.order(col, { ascending: true })
    const { data, error, status } = await q.range(from, from + want - 1)
    if (error) throw new FetchAllRowsError(error)
    if (status === 0) throw new FetchAllRowsError({ message: 'Request never reached the server' })
    return (data ?? []) as T[]
  }

  const out: T[] = []
  for (let from = 0; from < maxRows; ) {
    const pages: { from: number; want: number }[] = []
    for (let i = 0, f = from; i < CONCURRENT_PAGES && f < maxRows; i++) {
      const want = Math.min(pageSize, maxRows - f)
      pages.push({ from: f, want })
      f += want
    }
    // Promise.all rejects on the first failed page (later pages' rejections are handled by it, not unhandled).
    const batches = await Promise.all(pages.map((p) => readPage(p.from, p.want)))
    for (let i = 0; i < pages.length; i++) {
      out.push(...batches[i])
      if (batches[i].length < pages[i].want) return out // exhausted the result set
    }
    const last = pages[pages.length - 1]
    from = last.from + last.want
  }
  return out
}
