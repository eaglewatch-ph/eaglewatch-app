// lib/deployment-stats/rollup.ts
//
// O3 — the deployment-stats nightly rollup as a Vercel cron (was pg_cron).
//
// The pg_cron job could compute, but it could not TELL anyone when the day it
// rolled up was hollow: cron-health can only read a `degraded` verdict off a
// heartbeat cron (lib/cron-health/read.ts keys degraded on mode==='heartbeat'),
// so `deployment-stats-daily` spent PR1–PR3 with a degradedDrillHref it could
// never trigger. This route runs the SAME `compute_deployment_stats(p_date)`
// RPC, then checks what the day's compute actually had to work with.
//
// WHY A TRAILING WINDOW, NOT ONE DAY — movement metrics count a movement on
// the day it HAPPENED (stat_day of deployment_stat_events_for_day(): the
// effective date, or the roster sheet's exit date), not the day it was encoded, and encoding
// routinely lags: on prod only 39% of applied movements are applied on their
// effective day, 25% land 2–3 days late, resignations average a week, and a
// sheet-dated AWOL-permanent exit lands ~47 days after the AWOL date (max
// seen 125). A one-day rollup would freeze each day the morning after it, so
// every late filing would vanish. Recomputing the previous
// ROLLUP_TRAILING_DAYS every night (idempotent per day, ~0.1–0.2 s each)
// lets late filings land on their day for four months; anything later needs
// a manual ?from/?to.
//
// WHAT DEGRADES AND WHAT DOESN'T — the line matters:
//   - `demand_snapshots` / `kpi_daily_snapshots` empty for the day ⇒ degraded.
//     Both are written by their own nightly crons (23:55 PHT / KPI snapshot),
//     so an empty day means an UPSTREAM CRON FAILED and the guard-balance /
//     temporary-out / lacking-relievers metrics silently have no rows — the
//     exact failure O3 exists to surface.
//   - no movement event for the day ⇒ reported, NOT degraded. A quiet day is
//     indistinguishable from a filing gap (Jul 27 – Aug 12 2026 was one), and
//     alarming on every quiet day would teach everyone to ignore the alarm.
//     From the zero floor (2026-08-13) a quiet day is also WRITTEN as zeros
//     (every movement metric = 0), so `statRowsWritten` is never the sign of a
//     quiet day and `movementRows` = 0 stays a report, not a verdict.
//
// HOW THE EVENTS ARE COUNTED — the weekly roster import spreads its changes
// over the days since the previous import, so one event is expanded into many
// rows (one per day of its window) and counting rows of the all-days view
// would count a single status change once per day and expand EVERY day of
// history to do it. The check therefore asks deployment_stat_events_for_day()
// — the same single-day expansion the compute reads — and counts DISTINCT
// events (event_key: m:<movement> — which includes the returns the import filed — x:<sheet exit episode>, r:<import return it could not file>),
// never expanded rows. On a database without that function (the migration is
// applied after this code deploys, D10) the PostgREST/Postgres "function does
// not exist" error (PGRST202 / 42883) falls back to the old check: rows of
// v_deployment_stat_events for the day, which on the old schema is one row per
// event.
//
// Backfill: ?from/?to/?days exactly like the unmanned sweep — `to` clamped to
// yesterday (today's day is still happening), span capped. Sources are only
// checked, and staleness only assessed, for RECENT days
// (ROLLUP_STALE_ALERT_WINDOW_DAYS): a backfill into the pre-snapshot era must
// not file a degraded outcome about history everyone already knows is sparse,
// and 120 days × 4 count queries is not a cost worth paying every night for
// days that cannot alarm anyway.

import type { SupabaseClient } from '@supabase/supabase-js'
import { addDaysPHT, todayPHT } from '@/lib/datetime/pht'
import { fetchAllRows } from '@/lib/dashboard/fetch-all-rows'
import { MISSING_FUNCTION_CODES, hasCode } from './schema-errors'

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/

/** Nightly default: recompute this many trailing days ending yesterday. See
 *  the header for why one day is not enough. */
export const ROLLUP_TRAILING_DAYS = 120

/** Span cap — the nightly window plus a generous manual backfill chunk, small
 *  enough that a typo'd ?days can't run for an hour (the route's maxDuration
 *  is the hard stop). */
export const ROLLUP_MAX_DAYS = 180

/** Only days this recent can mark the run degraded — the alarm is "last
 *  night's upstream cron broke", not "May was sparse". */
export const ROLLUP_STALE_ALERT_WINDOW_DAYS = 7

export type RollupWindow = { from: string; to: string; days: number }

/** Inclusive day count between two yyyy-mm-dd dates. */
function spanDays(from: string, to: string): number {
  const a = Date.UTC(+from.slice(0, 4), +from.slice(5, 7) - 1, +from.slice(8, 10))
  const b = Date.UTC(+to.slice(0, 4), +to.slice(5, 7) - 1, +to.slice(8, 10))
  return Math.round((b - a) / 86_400_000) + 1
}

/**
 * Resolve the window to roll up. Pure — `today` injected. Mirrors
 * `resolveSweepWindow` (lib/unmanned/sweep.ts) so the two nightly routes
 * take the same query params with the same semantics:
 * - `to` defaults to yesterday and is clamped to yesterday.
 * - `from` defaults to `to - (days - 1)`; `days` defaults to
 *   ROLLUP_TRAILING_DAYS — the nightly run recomputes the trailing window so
 *   late-filed movements land on the day they happened.
 * - Span capped at ROLLUP_MAX_DAYS by moving `from` forward.
 * @throws on a malformed date or an inverted range — a bad backfill argument
 *   should stop the run loudly, not silently compute something else.
 */
export function resolveRollupWindow(
  input: { from?: string | null; to?: string | null; days?: number | null },
  today: string,
): RollupWindow {
  const yesterday = addDaysPHT(today, -1)

  if (input.from && !DATE_RE.test(input.from)) throw new Error(`Invalid \`from\`: ${input.from}`)
  if (input.to && !DATE_RE.test(input.to)) throw new Error(`Invalid \`to\`: ${input.to}`)

  let to = input.to || yesterday
  if (to > yesterday) to = yesterday

  const days = input.days && Number.isFinite(input.days) && input.days > 0
    ? Math.floor(input.days)
    : ROLLUP_TRAILING_DAYS

  let from = input.from || addDaysPHT(to, -(days - 1))
  if (from > to) throw new Error(`Empty window: from ${from} is after to ${to}`)

  const earliest = addDaysPHT(to, -(ROLLUP_MAX_DAYS - 1))
  if (from < earliest) from = earliest

  return { from, to, days: spanDays(from, to) }
}

/** What one rolled-up day had to work with, plus what it produced. */
export type RollupSourceCheck = {
  day: string
  /** Nightly per-detachment demand snapshot rows (23:55 PHT cron). */
  demandRows: number
  /** Daily KPI snapshot rows (guard balance). */
  kpiRows: number
  /** DISTINCT movement events counted on the day (deployment_stat_events_for_day(), by event_key; a spread import
   *  event is one event, not one per day of its window) — reported, never degrades. */
  movementRows: number
  /** `deployment_stat_daily` source='app' rows the compute left behind. */
  statRowsWritten: number
}

/**
 * Turn the per-day source checks into the cron's degraded verdict. Pure.
 * Only days within ROLLUP_STALE_ALERT_WINDOW_DAYS of `today` are assessed —
 * see the header. The detail names the day, the silent source, and what that
 * silence costs, so the cron-health error column reads as a diagnosis rather
 * than a boolean.
 */
export function assessStaleSources(
  checks: RollupSourceCheck[],
  today: string,
): { degraded: boolean; detail: string | null } {
  const alertFloor = addDaysPHT(today, -ROLLUP_STALE_ALERT_WINDOW_DAYS)
  const problems: string[] = []

  for (const c of checks) {
    if (c.day < alertFloor) continue
    const silent: string[] = []
    if (c.demandRows === 0) silent.push('demand_snapshots (temporary-out / lacking-relievers have no data)')
    if (c.kpiRows === 0) silent.push('kpi_daily_snapshots (guard balance has no data)')
    if (silent.length > 0) problems.push(`${c.day}: ${silent.join('; ')}`)
  }

  if (problems.length === 0) return { degraded: false, detail: null }
  return {
    degraded: true,
    detail: `Upstream source empty for the rolled-up day — the snapshot cron before this one likely failed. ${problems.join(' · ')}`,
  }
}

export type RollupResult = RollupWindow & {
  /** Days actually recomputed (== the window span). */
  computed: number
  /** Source checks for the days inside the alert window only — older days
   *  are recomputed but not checked (see the header). */
  sources: RollupSourceCheck[]
  degraded?: boolean
  degraded_detail?: string
}

async function countRows(
  sb: SupabaseClient,
  build: (q: ReturnType<SupabaseClient['from']>) => unknown,
  table: string,
): Promise<number> {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const q = (sb as any).from(table).select('*', { count: 'exact', head: true })
  const { count, error } = (await build(q)) as { count: number | null; error: { message: string } | null }
  if (error) throw new Error(`${table} count failed: ${error.message}`)
  return count ?? 0
}

/**
 * How many DISTINCT movement events count on `day` — the figure the source
 * check reports as `movementRows`. Reads deployment_stat_events_for_day(), the
 * very expansion the compute fn aggregates (keyed on the same stat_day), so the
 * check can never use a different rule than the thing it checks, and counts
 * `event_key`s: an import event spread over a window is ONE event however many
 * days it covers. Falls back to the pre-migration check (rows of
 * v_deployment_stat_events for the day) when the function does not exist yet.
 */
export async function countDayEvents(sb: SupabaseClient, day: string): Promise<number> {
  let rows: Array<{ event_key: string | null }>
  try {
    rows = await fetchAllRows<{ event_key: string | null }>(
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      () => (sb as any).rpc('deployment_stat_events_for_day', { p_day: day }).select('event_key'),
      1000,
      { tiebreak: 'event_key' },
    )
  } catch (e) {
    if (hasCode(e, MISSING_FUNCTION_CODES)) {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      return countRows(sb, (q) => (q as any).eq('stat_day', day), 'v_deployment_stat_events')
    }
    throw new Error(`deployment_stat_events_for_day(${day}) failed: ${e instanceof Error ? e.message : 'read failed'}`)
  }
  return new Set(rows.map((r) => r.event_key)).size
}

async function checkSources(sb: SupabaseClient, day: string): Promise<RollupSourceCheck> {
  const [demandRows, kpiRows, movementRows, statRowsWritten] = await Promise.all([
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    countRows(sb, (q) => (q as any).eq('snapshot_date', day), 'demand_snapshots'),
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    countRows(sb, (q) => (q as any).eq('day', day), 'kpi_daily_snapshots'),
    countDayEvents(sb, day),
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    countRows(sb, (q) => (q as any).eq('day', day).eq('source', 'app'), 'deployment_stat_daily'),
  ])

  return { day, demandRows, kpiRows, movementRows, statRowsWritten }
}

/**
 * Run the rollup for a window: recompute each day via the
 * `compute_deployment_stats` RPC (sequential — idempotent per day, ~0.1–0.2 s
 * each), then check the sources of the days inside the alert window in
 * parallel and fold them into the degraded verdict.
 */
export async function runDeploymentStatsRollup(
  sb: SupabaseClient,
  input: { from?: string | null; to?: string | null; days?: number | null },
  today: string = todayPHT(),
): Promise<RollupResult> {
  const window = resolveRollupWindow(input, today)

  const rollupDays: string[] = []
  for (let d = window.from; d <= window.to; d = addDaysPHT(d, 1)) rollupDays.push(d)

  for (const day of rollupDays) {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const { error } = await (sb as any).rpc('compute_deployment_stats', { p_date: day })
    if (error) throw new Error(`compute_deployment_stats(${day}) failed: ${error.message}`)
  }

  const alertFloor = addDaysPHT(today, -ROLLUP_STALE_ALERT_WINDOW_DAYS)
  const checkDays = rollupDays.filter((day) => day >= alertFloor)
  const sources = await Promise.all(checkDays.map((day) => checkSources(sb, day)))
  const { degraded, detail } = assessStaleSources(sources, today)

  return {
    ...window,
    computed: rollupDays.length,
    sources,
    ...(degraded ? { degraded: true, degraded_detail: detail ?? undefined } : {}),
  }
}
