// Finder for the "operational activity against a permanently-out guard" anomaly.
//
// A guard whose `employees.status` is one of the five terminal statuses
// (dismissed / backout / resigned / awol_permanent / deceased) is permanently
// out: the record must never go operational again (owner decision 2026-08-12 —
// a returning guard is re-enrolled as a NEW guard with a NEW guard code). Two
// shapes violate that, and both are collected here:
//
//   1. A MOVEMENT filed against a record that was already terminal. This is the
//      adjacent-code corruption: an `on_sick_leave` filed against a guard who
//      had resigned years earlier, because the code was off by one from the guard the row
//      was actually about. The 06:00 AWOL sweep then cascaded off it.
//   2. An approved GUARD REQUEST whose subject guard has since gone terminal.
//      It can never materialize — `materialize_one_request()` refuses it — so it
//      would otherwise sit approved forever with nothing to show for it.
//
// Both are now blocked at write time (#808 for movements, the materialization
// guard for requests), so this scan should stay empty. It exists because the
// original incident was found by luck during a roster reseed: a standing check
// turns that into something the system reports on itself.
//
// Terminal → terminal is NOT an anomaly. Re-recording or correcting an exit, or
// marking a resigned guard deceased, are real admin corrections — 7 such
// movements exist and are benign. The filter is the shared movement rule
// (`isMovementBlockedForTerminalGuard`), not "prior_status was terminal".

import type { SupabaseClient } from '@supabase/supabase-js'
import { EMPLOYEE_INACTIVE_STATUSES, isPermanentOutStatus } from '@/lib/employee-statuses'
import { isMovementBlockedForTerminalGuard } from '@/lib/quick-file/available-types'
import type { RequestType } from '@/lib/guard-requests/types'

export type TerminalGuardActivity = {
  /** Row id of the offending movement or request. */
  id: string
  kind: 'movement' | 'request'
  guard_id: string
  full_name: string | null
  guard_code: string | null
  /** The movement type, or the request type for a request row. */
  activity_type: string
  /** The terminal status the guard held when this was filed (movements: the
   *  `prior_status` snapshot; requests: their status right now). */
  terminal_status: string
  detachment_name: string | null
  /** Effective date (movement) or start date (request). */
  on_date: string | null
}

type MovementRow = {
  id: string
  guard_id: string
  movement_type: string
  prior_status: string | null
  effective_date: string | null
  employees: { full_name: string | null; guard_code: string | null } | null
  detachments: { name: string | null } | null
}

type RequestRow = {
  id: string
  request_type: RequestType
  subject_guard_id: string
  start_date: string | null
  employees: { full_name: string | null; guard_code: string | null; status: string | null } | null
  detachments: { name: string | null } | null
}

const TERMINAL = EMPLOYEE_INACTIVE_STATUSES as unknown as string[]

/**
 * Every movement and approved request that operates on a permanently-out guard.
 * Throws on query error so the caller can surface UNAVAILABLE.
 *
 * Both queries are narrow by construction — `prior_status` is terminal on a
 * couple of dozen rows agency-wide, and approved-unmaterialized requests are a
 * working set of a handful — so neither needs chunking or paging.
 */
export async function getTerminalGuardActivity(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  supabase: SupabaseClient<any, any, any>,
): Promise<TerminalGuardActivity[]> {
  const [movementsRes, requestsRes] = await Promise.all([
    // Multi-FK table: guard_id / ao_sic_id / rbtd_* all point at employees, and
    // detachment_id / borrowed_to / prior_detachment at detachments — so both
    // embeds must name their FK (CLAUDE.md: bare embed throws PGRST201).
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (supabase as any)
      .from('guard_movement_reports')
      .select('id, guard_id, movement_type, prior_status, effective_date, employees!guard_id(full_name, guard_code), detachments!detachment_id(name)')
      .in('prior_status', TERMINAL)
      // A cancelled movement has already been dealt with (the adjacent-code repair
      // cancelled rather than deleted its two rows, to keep the audit trail).
      .neq('review_status', 'cancelled'),
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (supabase as any)
      .from('guard_requests')
      .select('id, request_type, subject_guard_id, start_date, employees!inner(full_name, guard_code, status), detachments!detachment_id(name)')
      .eq('status', 'approved')
      .is('materialized_movement_id', null)
      .in('employees.status', TERMINAL),
  ])

  if (movementsRes.error) throw new Error(movementsRes.error.message)
  if (requestsRes.error) throw new Error(requestsRes.error.message)

  const movements: TerminalGuardActivity[] = ((movementsRes.data ?? []) as MovementRow[])
    // Terminal → terminal is legitimate; only the blocked types are anomalies.
    .filter((m) => isMovementBlockedForTerminalGuard(m.movement_type, m.prior_status))
    .map((m) => ({
      id: m.id,
      kind: 'movement' as const,
      guard_id: m.guard_id,
      full_name: m.employees?.full_name ?? null,
      guard_code: m.employees?.guard_code ?? null,
      activity_type: m.movement_type,
      terminal_status: m.prior_status ?? '',
      detachment_name: m.detachments?.name ?? null,
      on_date: m.effective_date,
    }))

  // No per-type filter for requests: all four request types materialize into
  // movement types that are blocked against a terminal record, so a terminal
  // guard rules out the request whatever its type. (The `.in()` above already
  // restricted the join to terminal statuses; this re-asserts it in TS so the
  // rule can't drift if the query is ever loosened.)
  const requests: TerminalGuardActivity[] = ((requestsRes.data ?? []) as RequestRow[])
    .filter((r) => isPermanentOutStatus(r.employees?.status))
    .map((r) => ({
      id: r.id,
      kind: 'request' as const,
      guard_id: r.subject_guard_id,
      full_name: r.employees?.full_name ?? null,
      guard_code: r.employees?.guard_code ?? null,
      activity_type: r.request_type,
      terminal_status: r.employees?.status ?? '',
      detachment_name: r.detachments?.name ?? null,
      on_date: r.start_date,
    }))

  // Newest first; undated rows last.
  return [...movements, ...requests].sort((a, b) => (b.on_date ?? '').localeCompare(a.on_date ?? ''))
}
