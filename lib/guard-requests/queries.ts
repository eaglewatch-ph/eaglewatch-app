// lib/guard-requests/queries.ts
//
// Server-side reads for the Guard Requests feature. These are NOT server
// actions (no `'use server'`) — they're plain async functions called from
// async server components (e.g. the supervisors-portal PendingRequestsCard,
// the Movements & Requests tab's records reader).
//
// Notes on deviations from the plan code (lines 2013-2076):
//   - getLatestStatusChange uses `.maybeSingle()` instead of `.single()`.
//     A freshly-created request always has a seeded audit row, but defensive
//     handling avoids the PGRST116 "no rows" error if the audit row hasn't
//     committed yet under a race.
//   - PostgREST embed syntax: the `!subject_guard_id` / `!detachment_id`
//     hint names the FK column so the join is unambiguous (the table has
//     multiple FKs that could resolve to employees/detachments).

import { createClient } from '@/lib/supabase/server'
import { selectInChunks } from '@/lib/supabase/chunked-in'
import { getRequestTodayPHT } from '@/lib/datetime/request-now'
import { loadEmployeePii } from '@/lib/employees/pii-lookup'
import type { CoguardVote } from './types'

export type CoguardVoteCounts = {
  agree: number
  disagree: number
  no_response: number
  total: number
}

export async function getRequestsForSupervisor(
  detachmentIds: string[],
  options: { sinceDays?: number } = {}
) {
  const supabase = await createClient()
  const since = new Date()
  since.setDate(since.getDate() - (options.sinceDays ?? 30))

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { data, error } = await (supabase as any)
    .from('guard_requests')
    .select(`
      *,
      employees!subject_guard_id ( id, full_name, guard_code ),
      detachments!detachment_id  ( name, area )
    `)
    // wide-scope-ok: the requesting supervisor's detachments, max 26
    .in('detachment_id', detachmentIds)
    .gte('created_at', since.toISOString())
    .order('start_date', { ascending: true })
    .limit(200)
  if (error) throw new Error(error.message)
  const rows = data ?? []

  // contact_number is closed to `authenticated` by the employees column
  // grant. `guard_requests` is supervisor-row-scoped via `detachmentIds`
  // above, so that query must stay on the session client — read the phone
  // number separately with the service-role client and splice it back in.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const guardIds = rows.map((r: any) => r.employees?.id as string | null | undefined)
  const piiByGuard = await loadEmployeePii(
    guardIds,
    ['contact_number'],
    'requireSupervisorOrAdminPage() in supervisors-portal/layout.tsx (PendingRequestsCard)',
  )
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  for (const r of rows as any[]) {
    if (r.employees) r.employees.contact_number = piiByGuard.get(r.employees.id)?.contact_number ?? null
  }
  return rows
}

export async function getCoguardVoteSummary(requestId: string): Promise<CoguardVoteCounts> {
  const supabase = await createClient()
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { data } = await (supabase as any)
    .from('guard_request_coguard_votes')
    .select('vote')
    .eq('request_id', requestId)
  const counts: CoguardVoteCounts = { agree: 0, disagree: 0, no_response: 0, total: 0 }
  for (const r of data ?? []) {
    const v = r.vote as CoguardVote
    if (v === 'agree' || v === 'disagree' || v === 'no_response') counts[v]++
    counts.total++
  }
  return counts
}

// Batched version of getCoguardVoteSummary. Pulls all votes for the
// supplied request ids in chunked .in() round-trips (URL-length rule —
// callers like the portal records reader can pass a full 200-row page of
// ids), then buckets them in JS so per-row table rendering doesn't fan out
// into N queries. Returns a Map keyed by request_id; ids with no vote rows
// seeded yield zero counts.
export async function getCoguardVoteSummaries(
  requestIds: string[],
): Promise<Map<string, CoguardVoteCounts>> {
  const out = new Map<string, CoguardVoteCounts>()
  if (requestIds.length === 0) return out
  // Pre-seed zero counts for every id so callers can `.get(id) ?? zero` or
  // trust the map to always answer.
  for (const id of requestIds) {
    out.set(id, { agree: 0, disagree: 0, no_response: 0, total: 0 })
  }
  const supabase = await createClient()
  // Dedupe before chunking — a duplicate id split across chunks would
  // double-count its vote rows (dedup is the caller's job per selectInChunks).
  const data = await selectInChunks<{ request_id: string; vote: string }>(
    Array.from(new Set(requestIds)),
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (chunk) => (supabase as any)
      .from('guard_request_coguard_votes')
      .select('request_id, vote')
      .in('request_id', chunk),
  )
  for (const r of data) {
    const bucket = out.get(r.request_id)
    if (!bucket) continue
    const v = r.vote as CoguardVote
    if (v === 'agree' || v === 'disagree' || v === 'no_response') bucket[v]++
    bucket.total++
  }
  return out
}

// Most-recent approved + materialized Vacation Leave for a guard. Used by
// the supervisor roster's "Extend Vacation Leave" affordance: when a guard's
// employees.status is `on_vacation_leave`, we look up the row that put them
// there so the new extension request can pre-fill its start date (= end + 1)
// and surface a "continuing from …" banner.
//
// Why approved + materialized and not just "the row whose date window
// contains today": a guard could have multiple historical approved VLs.
// Filtering by `materialized_movement_id IS NOT NULL` narrows to rows the
// cron has actually applied to employees.status — i.e., the one that put
// the guard into `on_vacation_leave`.
//
// We also require `end_date >= today` so a historical VL that already ended
// can never match — even if `employees.status` drifted out of sync. Ordering
// by `end_date DESC` then surfaces the truly-active VL (the one with the
// latest end date, which is the one still in effect today).
//
// Returns null when there's no matching row (e.g., guard's status was set
// manually, not via a request). The caller falls back to today + 1 as start.
export async function getActiveVlForGuard(guardId: string): Promise<{
  id: string
  end_date: string | null
  location_during_leave: string | null
} | null> {
  const supabase = await createClient()
  const today = getRequestTodayPHT()
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { data } = await (supabase as any)
    .from('guard_requests')
    .select('id, end_date, location_during_leave')
    .eq('subject_guard_id', guardId)
    .eq('request_type', 'vacation_leave')
    .eq('status', 'approved')
    .not('materialized_movement_id', 'is', null)
    .gte('end_date', today)
    .order('end_date', { ascending: false })
    .limit(1)
    .maybeSingle()
  return data ?? null
}

export async function getLatestStatusChange(requestId: string) {
  const supabase = await createClient()
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { data } = await (supabase as any)
    .from('guard_request_audit')
    .select('to_status, actor_id, actor_role, occurred_at, reason')
    .eq('request_id', requestId)
    .order('occurred_at', { ascending: false })
    .limit(1)
    .maybeSingle()
  return data
}

// SLA / queue-health metrics for the admin queue header strip.
//
//   - median_decision_hours : filed_at → most-recent of (approved_at,
//                             flagged_at, cancelled_at), median over rows
//                             decided in the last 30 days. "Most-recent"
//                             matters for rows that visited multiple
//                             decision states (e.g.
//                             pending → flagged → cancelled): we want the
//                             FINAL decision time, not the first.
//   - open_count            : count of pending rows right now.
//   - oldest_pending_days   : days since the oldest pending row was filed.
//
// Returns null for the median / oldest values when there's nothing to
// measure, so callers can render an em-dash instead of "0h".
//
// Backed by the `public.get_queue_metrics()` SECURITY DEFINER RPC — a
// single round-trip + aggregate pass instead of three JS-side queries.
// Migration: supabase/migrations/20260518101900_queue_metrics_rpc.sql.
export type QueueMetrics = {
  median_decision_hours: number | null
  open_count: number
  oldest_pending_days: number | null
}

export async function getQueueMetrics(): Promise<QueueMetrics> {
  const supabase = await createClient()
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { data, error } = await (supabase as any).rpc('get_queue_metrics')
  if (error) {
    // Failing fast here would make the whole admin queue page error out.
    // Degrade to neutral metrics so the queue tables still render and the
    // admin can act on the data they came here for. The error surfaces
    // in the server log via console.error.
    console.error('[guard-requests] get_queue_metrics RPC failed:', error)
    return {
      median_decision_hours: null,
      open_count: 0,
      oldest_pending_days: null,
    }
  }
  // The RPC returns a TABLE with one row. supabase-js maps it to an
  // array; pluck row 0.
  const row = Array.isArray(data) ? data[0] : data
  if (!row) {
    return {
      median_decision_hours: null,
      open_count: 0,
      oldest_pending_days: null,
    }
  }
  // Postgres numeric → JS string via supabase-js. Coerce explicitly and
  // map non-numeric / NaN values to null so downstream formatters see a
  // clean shape.
  const toNumberOrNull = (v: unknown): number | null => {
    if (v == null) return null
    const n = typeof v === 'number' ? v : Number(v)
    return Number.isFinite(n) ? n : null
  }
  return {
    median_decision_hours: toNumberOrNull(row.median_decision_hours),
    open_count: Number(row.open_count) || 0,
    oldest_pending_days: toNumberOrNull(row.oldest_pending_days),
  }
}
