// Server-only reader for `public.deployment_stat_daily`. Mirrors the
// lib/allowance/history-reader.ts pattern: `createClient` from
// `@/lib/supabase/server`, `(supabase as any)` cast (the generated
// `Database` type is stale and doesn't know this table yet), thrown Error on
// query failure. DB I/O only — shaping lives in ./shape.ts.

import type { SupabaseClient } from '@supabase/supabase-js'
import { createClient } from '@/lib/supabase/server'
import { fetchAllRows } from '@/lib/dashboard/fetch-all-rows'
import { selectAllInChunks } from '@/lib/supabase/chunked-in'
import type { ImportStateRow, StatRow, StatSource } from './types'
import { manualMetricKeys } from './summary-source-status'
import { withoutLoanDetRows } from './loans-by-detachment'
import { MISSING_COLUMN_CODES, MISSING_TABLE_CODES, hasCode } from './schema-errors'
import type { ManualCoverageRow } from './manual-staleness'

export type LoadStatsArgs = {
  from: string
  to: string
  metricKeys?: string[]
  sources?: StatSource[]
  /**
   * Keep the per-detachment loan rows (dim `det:<uuid>` / `det:none` of loans_started / loans_returned, #1906). Off by default: they carry a
   * detachment uuid per row and every reader of the loan keys selects `dim = 'total'`, so no caller should receive them by accident (h23).
   * Only the Movements statistics page sets this: it builds the "Loans by borrowing detachment" card from them on the server.
   */
  includeLoanDetRows?: boolean
}

// D10 (design 2026-10-30): this code deploys BEFORE the migration is applied, so it must also work on the
// OLD schema. A missing column surfaces as PostgREST PGRST204 or Postgres 42703; a missing table as
// PGRST205 or 42P01 (codes in ./schema-errors). FetchAllRowsError carries PostgREST's `code`, so the readers
// below branch on it.

// `deployment_stat_daily` has no `id` column — its primary key is the
// composite (day, metric_key, dim, source), so that full key must be passed
// as the fetchAllRows tiebreak or OFFSET paging silently drops/duplicates
// rows (see fetchAllRows's docblock).
const PK_TIEBREAK = ['day', 'metric_key', 'dim', 'source']

/**
 * Loads `deployment_stat_daily` rows for a day range, optionally narrowed to
 * a set of metric keys and/or sources.
 *
 * `metricKeys` / `sources` are always short literal lists supplied by the
 * page (a handful of metric keys, at most the 3 known sources) — never a
 * wide id set — so `.in()` is safe here despite the repo's
 * `npm run lint:wide-scope` CI guard, which flags `.in()` on scope/id
 * columns, not small enum-like columns like these.
 *
 * Every row carries `estimated` (the ≈ share of `value`, 0 = exact). On a
 * database without that column the read is repeated once without it and all
 * rows come back exact (`estimated: 0`).
 *
 * The per-detachment loan rows (`det:` dims) are dropped unless `includeLoanDetRows` is set.
 *
 * `sb` is the client to read through; omitted = the request's cookie client (`createClient()`). A cron passes its
 * service-role client, since it has no cookies.
 */
export async function loadStats(args: LoadStatsArgs, sb?: SupabaseClient): Promise<StatRow[]> {
  const rows = await readWithOldSchemaRetry(args, sb)
  return args.includeLoanDetRows ? rows : withoutLoanDetRows(rows)
}

async function readWithOldSchemaRetry(args: LoadStatsArgs, sb?: SupabaseClient): Promise<StatRow[]> {
  try {
    return await readDailyRows(args, true, sb)
  } catch (e) {
    // Old schema (migration not applied yet): read again without `estimated`;
    // every value is then exact. Any other failure — and a failed retry — throws.
    if (!hasCode(e, MISSING_COLUMN_CODES)) throw e
    return readDailyRows(args, false, sb)
  }
}

async function readDailyRows(args: LoadStatsArgs, withEstimated: boolean, sb?: SupabaseClient): Promise<StatRow[]> {
  const { from, to, metricKeys, sources } = args
  const supabase = sb ?? (await createClient())

  const rows = await fetchAllRows<{
    day: string
    metric_key: string
    dim: string
    value: string | number
    estimated?: string | number | null
    source: StatSource
  }>(
    () => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      let q = (supabase as any)
        .from('deployment_stat_daily')
        .select(withEstimated ? 'day, metric_key, dim, value, estimated, source' : 'day, metric_key, dim, value, source')
        .gte('day', from)
        .lte('day', to)
        .order('day', { ascending: true })
      if (metricKeys && metricKeys.length > 0) q = q.in('metric_key', metricKeys)
      if (sources && sources.length > 0) q = q.in('source', sources)
      return q
    },
    1000,
    { tiebreak: PK_TIEBREAK },
  )

  // PostgREST returns `numeric` columns as strings — coerce to number so
  // callers (charts, sums) don't silently do string concatenation instead
  // of arithmetic. `day` stays the bare 'YYYY-MM-DD' string PostgREST
  // returns; no re-anchoring here.
  return rows.map((r) => ({
    day: r.day,
    metric_key: r.metric_key,
    dim: r.dim,
    value: typeof r.value === 'string' ? Number(r.value) : r.value,
    estimated: r.estimated == null ? 0 : Number(r.estimated),
    source: r.source,
  }))
}

/**
 * The weekly-import state of each day in [from, to] (`deployment_stat_import_state`,
 * one row per computed day >= the zero floor): whether an import has covered the
 * day yet, and which run covers it. Days before the floor have no row.
 *
 * Returns [] while the table does not exist (migration not applied yet, D10) so
 * the pages simply show no markers; any other error throws. Projected here, on
 * the server, to exactly the fields the UI needs (`computed_at` etc. never reach
 * the client) — the page hands this array straight to the client components.
 *
 * `sb` as in loadStats (omitted = the cookie client).
 */
export async function loadImportState(from: string, to: string, sb?: SupabaseClient): Promise<ImportStateRow[]> {
  try {
    return await readImportState(from, to, true, true, sb)
  } catch (e) {
    // [X2] The run-span columns arrive with the migration, after this code deploys: without them read again and the
    // "View the returns it filed" link simply does not show. The window columns (window_end, first_run_day) arrive
    // with a later migration: without them the windows read as ending on the run day (today's behaviour). Each
    // retry drops one more group; any other failure goes on to the caller.
    if (!hasCode(e, MISSING_COLUMN_CODES)) throw e
  }
  try {
    return await readImportState(from, to, true, false, sb)
  } catch (e) {
    if (!hasCode(e, MISSING_COLUMN_CODES)) throw e
    return readImportState(from, to, false, false, sb)
  }
}

async function readImportState(
  from: string, to: string, withSpan: boolean, withWindow: boolean, sb?: SupabaseClient,
): Promise<ImportStateRow[]> {
  const supabase = sb ?? (await createClient())

  let rows: Array<{
    day: string
    awaiting: boolean
    run_day: string | null
    window_start: string | null
    batch_events: string | number | null
    batch_returns: string | number | null
    run_span_start?: string | null
    run_span_end?: string | null
    window_end?: string | null
    first_run_day?: string | null
  }>
  try {
    rows = await fetchAllRows(
      () =>
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        (supabase as any)
          .from('deployment_stat_import_state')
          .select(
            'day, awaiting, run_day, window_start, batch_events, batch_returns' +
              (withSpan ? ', run_span_start, run_span_end' : '') +
              (withWindow ? ', window_end, first_run_day' : ''),
          )
          .gte('day', from)
          .lte('day', to),
      1000,
      // `day` is the primary key, so this IS the unique ascending order.
      { tiebreak: 'day' },
    )
  } catch (e) {
    if (hasCode(e, MISSING_TABLE_CODES)) return []
    throw e
  }

  return rows.map((r) => ({
    day: r.day,
    awaiting: r.awaiting,
    run_day: r.run_day,
    window_start: r.window_start,
    batch_events: r.batch_events == null ? null : Number(r.batch_events),
    batch_returns: r.batch_returns == null ? null : Number(r.batch_returns),
    ...(r.run_span_start && r.run_span_end ? { run_span_start: r.run_span_start, run_span_end: r.run_span_end } : {}),
    ...(r.window_end ? { window_end: r.window_end } : {}),
    ...(r.first_run_day ? { first_run_day: r.first_run_day } : {}),
  }))
}

export type StatCoverageSummary = {
  metric_key: string
  source: StatSource
  /** Distinct days with a row. From the zero floor (2026-08-13) a quiet day is a written 0, so this counts
   *  zero-filled days too: the Data Coverage panel labels it "days computed", not "days with data". */
  days: number
  rowsTotal: number
  minDay: string
  maxDay: string
}

/**
 * Per-(metric_key, source) coverage summary for the Data Coverage panel: how
 * many distinct days have data, and the first/last day.
 *
 * Reads the `v_deployment_stat_coverage` aggregate view — ONE request for
 * ~40 rows. Counting this in TypeScript instead would mean paging the whole
 * table (~8.9k rows / 9 round trips today, growing ~50 rows a day) just to
 * produce a handful of counts.
 */
export async function loadStatCoverageSummary(): Promise<StatCoverageSummary[]> {
  const supabase = await createClient()

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { data, error } = await (supabase as any)
    .from('v_deployment_stat_coverage')
    .select('metric_key, source, days, rows_total, min_day, max_day')
    .order('metric_key', { ascending: true })
    .order('source', { ascending: true })
  if (error) throw new Error(`Deployment stats coverage load failed: ${error.message}`)

  type CoverageRow = {
    metric_key: string
    source: StatSource
    days: number | string
    rows_total: number | string
    min_day: string
    max_day: string
  }

  // PostgREST returns bigint counts as strings — coerce like `value` above.
  return ((data ?? []) as CoverageRow[]).map((r) => ({
    metric_key: r.metric_key,
    source: r.source,
    days: Number(r.days),
    rowsTotal: Number(r.rows_total),
    minDay: r.min_day,
    maxDay: r.max_day,
  }))
}

/**
 * Max recorded day per manual-enterable metric × source, from the
 * v_deployment_stat_coverage view (grouped in the DB — a few dozen rows at
 * most (12 metrics × up to 3 sources), not a table scan). An error does not
 * fail the page: it comes back as `{ rows: [], failed: true }`, so a caller can
 * tell "could not check" from a real empty list instead of showing "all fresh".
 */
export async function loadManualCoverage(): Promise<{ rows: ManualCoverageRow[]; failed: boolean }> {
  const supabase = await createClient()
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { data, error } = await (supabase as any)
    .from('v_deployment_stat_coverage')
    .select('metric_key, source, max_day')
    .in('metric_key', manualMetricKeys())
  if (error) {
    console.error('[manual-staleness] loadManualCoverage failed', error)
    return { rows: [], failed: true }
  }
  return { rows: (data ?? []) as ManualCoverageRow[], failed: false }
}

/**
 * Names of the detachments the Loans by borrowing detachment card lists, resolved on the server so the client never
 * sees an id-to-name lookup (ids ride only in the row links). Chunked (h12). A failed read logs a constant line and
 * returns an empty map: the card then labels its rows "Unnamed detachment" instead of failing the page.
 * `sb` as in loadStats (omitted = the cookie client).
 */
export async function loadDetachmentNames(ids: string[], sb?: SupabaseClient): Promise<Map<string, string>> {
  const names = new Map<string, string>()
  if (ids.length === 0) return names
  try {
    const supabase = sb ?? (await createClient())
    const rows = await selectAllInChunks<{ id: string; name: string | null }>(ids, (chunk) =>
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (supabase as any).from('detachments').select('id, name').in('id', chunk),
    )
    for (const r of rows) if (r.name) names.set(r.id, r.name)
  } catch {
    console.error('[deployment-stats] loan detachment names read failed')
  }
  return names
}
