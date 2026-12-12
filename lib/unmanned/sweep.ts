// Nightly unmanned-post materialization sweep.
//
// WHY THIS EXISTS. `unmanned_post_reviews` rows were LAZY: they only came into
// being when an admin loaded Manpower Deviation ?type=unmanned / ?type=all,
// which materialized the last 7 days for whatever scope that admin could see.
// Nobody loaded the page after 2026-07-28, so the table simply stopped — the
// reviewer queue had no idea it was missing three weeks, and every downstream
// reader (the `unmanned_post` deployment stat, non_compliance_load, the
// compliance overview) read the silence as "no unmanned posts".
//
// This sweep runs the same materialization on a schedule instead, over the
// full McDonald's + Planet Sports scope, so the rows exist whether or not
// anyone visits. The page's on-load materialization stays exactly as it was —
// it is now a top-up for TODAY (which the sweep deliberately skips) rather
// than the only writer.
//
// LOOKBACK, NOT JUST YESTERDAY. DTR lands late: sound-offs arrive through the
// shift, night-shift rows for "yesterday" are still being filed at 06:00, and
// corrections land days later. So each run re-materializes a trailing window.
// That is safe by construction — materializeUnmannedReviewsForPeriod refreshes
// the counts on pending rows, auto-closes pending rows whose gap has since
// resolved, and never touches an approved / denied / audited row.
//
// NEVER TODAY. The window always ends yesterday PHT. Today's DTR is by
// definition half-filed, so sweeping it would file a wall of "unmanned" rows
// that auto-close tomorrow — noise in a queue humans work through.

import 'server-only'
import { addDaysPHT, todayPHT } from '@/lib/datetime/pht'
import { fetchAllRows } from '@/lib/dashboard/fetch-all-rows'
import { loadUnmannedGaps } from './load-gaps'
import { materializeUnmannedReviewsForPeriod } from './materialize'

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type SupabaseLike = any

/** Trailing days re-materialized on a default run. Twice the page's 7-day
 *  window, because the page only ever covered what someone happened to look
 *  at and late DTR routinely lands beyond a week. */
export const UNMANNED_SWEEP_LOOKBACK_DAYS = 14

/** Hard ceiling on a single run's span. A `?from=` typo should not sweep a
 *  year in one request — backfills chunk instead. */
export const UNMANNED_SWEEP_MAX_DAYS = 45

/** The clients Manpower Deviation covers. Same two the page resolves, so the
 *  sweep can never materialize a detachment the reviewers cannot see. */
export const UNMANNED_SWEEP_CLIENTS = ['McDonalds', 'Planet Sports'] as const

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/

export type SweepWindow = { from: string; to: string; days: number }

/**
 * Resolve the window to sweep. Pure — `today` is injected so this is testable
 * and so the caller controls the PHT anchor.
 *
 * - `to` defaults to yesterday, and is CLAMPED to yesterday if a later date is
 *   requested (see "NEVER TODAY" above).
 * - `from` defaults to `to - (days - 1)`; `days` defaults to the lookback.
 * - The span is capped at UNMANNED_SWEEP_MAX_DAYS by moving `from` forward,
 *   so an over-wide request narrows rather than failing.
 *
 * @throws on a malformed date or an inverted range — a bad backfill argument
 *   should stop the run loudly, not silently sweep something else.
 */
export function resolveSweepWindow(
  input: { from?: string | null; to?: string | null; days?: number | null },
  today: string,
): SweepWindow {
  const yesterday = addDaysPHT(today, -1)

  if (input.from && !DATE_RE.test(input.from)) throw new Error(`Invalid \`from\`: ${input.from}`)
  if (input.to && !DATE_RE.test(input.to)) throw new Error(`Invalid \`to\`: ${input.to}`)

  let to = input.to || yesterday
  if (to > yesterday) to = yesterday

  const days = input.days && Number.isFinite(input.days) && input.days > 0
    ? Math.floor(input.days)
    : UNMANNED_SWEEP_LOOKBACK_DAYS

  let from = input.from || addDaysPHT(to, -(days - 1))
  if (from > to) throw new Error(`Empty window: from ${from} is after to ${to}`)

  const earliest = addDaysPHT(to, -(UNMANNED_SWEEP_MAX_DAYS - 1))
  let capped = false
  if (from < earliest) {
    from = earliest
    capped = true
  }

  const span = spanDays(from, to)
  if (capped) {
    console.warn('[unmanned-sweep] window capped — sweeping a shortened range', {
      maxDays: UNMANNED_SWEEP_MAX_DAYS,
      fromDate: from,
      toDate: to,
    })
  }
  return { from, to, days: span }
}

/** Inclusive day count between two yyyy-mm-dd dates. */
function spanDays(from: string, to: string): number {
  const a = Date.UTC(+from.slice(0, 4), +from.slice(5, 7) - 1, +from.slice(8, 10))
  const b = Date.UTC(+to.slice(0, 4), +to.slice(5, 7) - 1, +to.slice(8, 10))
  return Math.round((b - a) / 86_400_000) + 1
}

export type SweepResult = {
  from: string
  to: string
  days: number
  detachments: number
  gaps: number
  insertedCount: number
  refreshedCount: number
  autoClosedCount: number
}

/**
 * Materialize unmanned-post review rows for the resolved window across the
 * full Manpower Deviation client scope. Idempotent: re-running the same window
 * inserts nothing new, refreshes drifted counts, and auto-closes resolved gaps.
 */
export async function runUnmannedMaterializeSweep(
  supabase: SupabaseLike,
  input: { from?: string | null; to?: string | null; days?: number | null } = {},
  now: string = todayPHT(),
): Promise<SweepResult> {
  const { from, to, days } = resolveSweepWindow(input, now)

  const { data: clientRows, error: clientErr } = await supabase
    .from('clients')
    .select('id, name')
    .in('name', [...UNMANNED_SWEEP_CLIENTS])
  if (clientErr) throw new Error(`unmanned sweep (clients): ${clientErr.message}`)

  const clientIds = ((clientRows ?? []) as { id: string }[]).map((c) => c.id)
  if (!clientIds.length) {
    // No McDo / PS client rows at all — an empty database (e2e replay) or a
    // renamed client. Either way there is nothing to sweep; say so rather than
    // reporting a successful zero.
    return { from, to, days, detachments: 0, gaps: 0, insertedCount: 0, refreshedCount: 0, autoClosedCount: 0 }
  }

  const detRows = await fetchAllRows<{ id: string }>(() =>
    supabase
      .from('detachments')
      .select('id')
      // wide-scope-ok: filters client_id with the 1-2 McDo/PS ids, the deliberate indirection
      .in('client_id', clientIds),
  )
  const detachmentIds = detRows.map((d) => d.id)
  if (!detachmentIds.length) {
    return { from, to, days, detachments: 0, gaps: 0, insertedCount: 0, refreshedCount: 0, autoClosedCount: 0 }
  }

  const gaps = await loadUnmannedGaps(supabase, {
    scope: { mode: 'client', clientIds },
    detachmentIds,
    from,
    to,
  })

  const result = await materializeUnmannedReviewsForPeriod(supabase, {
    visibleDetachmentIds: detachmentIds,
    periodStart: from,
    periodEnd: to,
    gaps,
  })

  return { from, to, days, detachments: detachmentIds.length, gaps: gaps.length, ...result }
}
