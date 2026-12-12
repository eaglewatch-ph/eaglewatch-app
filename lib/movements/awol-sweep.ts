// AWOL (Unverified) auto-status sweep — pure selection logic.
//
// The daily cron fetches v_overdue_movements + the matching employees, then asks
// selectFlipTargets which guards to flip to awol_unverified. A guard is flipped
// only if their CURRENT employees.status is still the exact overdue leave (the
// conservative predicate the spec locks in) — never over a different recorded
// leave, never over an already-awol / exited status, and never when they've
// quietly returned to on_duty. One flip per guard, driven by the latest source.
//
// The actual flip is the atomic SECURITY-DEFINER RPC apply_awol_unverified; this
// module only decides WHO and surfaces the cross-status guards for manual review.

import { EMPLOYEE_INACTIVE_STATUSES } from '@/lib/employee-statuses'
import { createAdminClient } from '@/lib/supabase/admin'
import { selectInChunks } from '@/lib/supabase/chunked-in'
import { notifyAwolFlip } from './awol-notify'

// Statuses that mean "do not (re)flip": the four AWOL pipeline statuses
// (idempotency — a flipped guard must not re-flip) plus the five permanently-
// inactive exit statuses (a separated guard is never auto-AWOL'd).
export const AWOL_SCREEN = new Set<string>([
  'awol_unverified', 'awol_confirmed', 'awol_notice_sent', 'awol_permanent',
  ...EMPLOYEE_INACTIVE_STATUSES,
])

/** The fixed RAISE text of apply_awol_unverified when the guard's store has closed (3b-1 B10). */
export const APPLY_AWOL_STORE_CLOSED = 'apply_awol_unverified: the store has closed'

export type OverdueRow = {
  id: string
  guard_id: string
  movement_type: string
  created_at: string
  effective_date?: string | null
  expected_return?: string | null
  detachment_id?: string | null
}

export type Emp = { status: string; detachment_id: string | null }

export type Target = {
  guardId: string
  sourceMovementId: string
  leave: string
  start?: string | null
  end?: string | null
  detachmentId?: string | null
}

export type CrossLeaveSkip = { guardId: string; status: string; overdueLeave: string }

/**
 * Decide which overdue-leave guards to flip to awol_unverified.
 *
 * @param rows   v_overdue_movements rows (may contain several per guard)
 * @param empById  current employees keyed by guard id (status + detachment)
 * @returns flip: one Target per flippable guard (latest source wins);
 *          skippedCrossLeave: guards whose live status is some OTHER non-screened
 *          status than the overdue leave (a different leave, on_duty, etc.) — these
 *          are intentionally NOT auto-AWOL'd and are surfaced for manual review.
 */
export function selectFlipTargets(rows: OverdueRow[], empById: Map<string, Emp>) {
  // Collapse to one row per guard: the latest created_at drives prior_status,
  // dates and the chip (matches the multi-leave tiebreak in the spec).
  const latest = new Map<string, OverdueRow>()
  for (const r of rows) {
    const cur = latest.get(r.guard_id)
    if (!cur || r.created_at > cur.created_at) latest.set(r.guard_id, r)
  }

  const flip: Target[] = []
  const skippedCrossLeave: CrossLeaveSkip[] = []

  for (const [guardId, r] of latest) {
    const e = empById.get(guardId)
    if (!e) continue                          // no employee row → skip silently
    if (AWOL_SCREEN.has(e.status)) continue   // already AWOL / exited → idempotent skip
    if (e.status !== r.movement_type) {
      // live status is some other (non-screened) status: a different active leave,
      // on_duty (returned-not-closed), etc. Do not auto-AWOL over it.
      skippedCrossLeave.push({ guardId, status: e.status, overdueLeave: r.movement_type })
      continue
    }
    flip.push({
      guardId,
      sourceMovementId: r.id,
      leave: r.movement_type,
      start: r.effective_date,
      end: r.expected_return,
      detachmentId: r.detachment_id ?? e.detachment_id,
    })
  }

  return { flip, skippedCrossLeave }
}

// ============================================================================
// The sweep runner (server-only — uses the service-role client + the atomic RPC).
// Called by the daily cron route. Self-gates on the kill-switch and a runaway cap.
// ============================================================================

// Abort the run (flip NOTHING) if the would-flip set exceeds this. Guards against
// a swollen v_overdue_movements from a reseed / bulk leave entry suddenly AWOL-ing
// a large batch. NOTE: this counts only guards still ON the exact lapsed leave
// (the actual flip set) — not the whole on-leave population (~80–100), most of
// whom have already returned-without-closing and are skipped. The real flip
// cohort is usually single digits, but a first catch-up run or a busy day can be
// larger. Tunable live via the AWOL_UNVERIFIED_CAP env var (no redeploy) so the
// safety brake can be raised without a code change; default 80.
export const AWOL_RUNAWAY_CAP_DEFAULT = 80
export function awolRunawayCap(): number {
  const n = Number(process.env.AWOL_UNVERIFIED_CAP)
  return Number.isFinite(n) && n > 0 ? n : AWOL_RUNAWAY_CAP_DEFAULT
}

export type SweepResult = {
  // dry-run / kill-switch off
  skipped?: boolean
  // runaway cap tripped
  aborted?: boolean
  // always reported
  wouldFlip: number
  crossLeave: number
  // only when the switch is on and the cap is clear
  flipped?: number
  errors?: number
  // flips the RPC refused because the guard's store has closed (3b-1 B10): not an error, counted apart
  skippedClosedStore?: number
  // guards whose live status is a different non-screened status (manual review)
  crossLeaveGuards?: CrossLeaveSkip[]
  // flipped guards the sweep could not reach (no login + no email) — the
  // supervisor notice flagged "phone them"; surfaced here for the run report.
  couldNotNotify?: { guardId: string; name: string }[]
}

// Employee fields the sweep needs: status + detachment for selection, plus the
// guard's contact channels for the flip notification.
type SweepEmp = {
  id: string
  status: string
  detachment_id: string | null
  user_id: string | null
  email: string | null
  full_name: string | null
  guard_code: string | null
}

/**
 * Run one AWOL-Unverified sweep.
 *
 * Always logs the would-flip set + count + the cross-leave list (the dry run).
 * Returns `{ skipped }` when AWOL_UNVERIFIED_SWEEP_ENABLED !== 'true' (default),
 * `{ aborted }` when the cohort exceeds the runaway cap (awolRunawayCap), else flips each target
 * via the atomic apply_awol_unverified RPC.
 *
 * @param opts.notify  fire per-flip notifications (daily=true; backfill=false).
 *                     Wired in PR3 — a no-op here.
 */
export async function runAwolUnverifiedSweep(
  opts: { notify?: boolean } = {},
): Promise<SweepResult> {
  const { notify = false } = opts
  const supabase = createAdminClient()

  // 1. Overdue leaves (the view already excludes flipped/closed/returned rows).
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { data: overdue, error: oErr } = await (supabase as any)
    .from('v_overdue_movements')
    .select('id, guard_id, movement_type, created_at, effective_date, expected_return, detachment_id')
  if (oErr) throw new Error(`[awol-sweep] overdue fetch failed: ${oErr.message}`)
  const rows = (overdue ?? []) as OverdueRow[]

  // 2. Live employee status for each overdue guard (the selection predicate).
  // Chunked .in() — the overdue cohort is usually small, but a swollen view
  // (reseed / bulk leave) could exceed the URL-length limit and silently
  // truncate (CLAUDE.md hard rule). A truncated fetch would just leave those
  // guards out of empById → skipped by `if (!e) continue` (fail-safe, no wrong
  // flip), but chunking avoids the miss entirely.
  const guardIds = [...new Set(rows.map((r) => r.guard_id))]
  const empById = new Map<string, Emp>()
  const empFullById = new Map<string, SweepEmp>()
  const emps = await selectInChunks<SweepEmp>(
    guardIds,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (chunk) => (supabase as any)
      // pii-read: service-role — cron-only sweep; the client is service-role and there is no interactive user
      .from('employees')
      .select('id, status, detachment_id, user_id, email, full_name, guard_code')
      .in('id', chunk),
  )
  for (const e of emps) {
    empById.set(e.id, { status: e.status, detachment_id: e.detachment_id })
    empFullById.set(e.id, e)
  }

  const { flip, skippedCrossLeave } = selectFlipTargets(rows, empById)

  // Dry-run log — always, before any mutation, so even the kill-switch-off path
  // and the aborted path leave an audit trail of who WOULD have flipped.
  console.log(
    `[awol-sweep] wouldFlip=${flip.length} crossLeave=${skippedCrossLeave.length}`,
    JSON.stringify({
      flip: flip.map((t) => ({ guardId: t.guardId, leave: t.leave, end: t.end })),
      crossLeave: skippedCrossLeave,
    }),
  )

  const base = { wouldFlip: flip.length, crossLeave: skippedCrossLeave.length, crossLeaveGuards: skippedCrossLeave }

  // Kill-switch: default OFF → dry-run only.
  if (process.env.AWOL_UNVERIFIED_SWEEP_ENABLED !== 'true') {
    return { skipped: true, ...base }
  }

  // Runaway cap: flip nothing, alert.
  const cap = awolRunawayCap()
  if (flip.length > cap) {
    console.error('[awol-sweep] ABORT: wouldFlip exceeds cap — flipping nothing', { count: flip.length, cap })
    return { aborted: true, ...base }
  }

  // Execute — one atomic RPC per target.
  let flipped = 0
  let errors = 0
  let skippedClosedStore = 0
  const couldNotNotify: { guardId: string; name: string }[] = []
  for (const t of flip) {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const { data: newId, error } = await (supabase as any).rpc('apply_awol_unverified', {
      p_guard_id: t.guardId,
      p_source_movement_id: t.sourceMovementId,
    })
    if (error) {
      // 3b-1 B10: apply_awol_unverified refuses (P0001, nothing written) a flip for a guard whose store has closed: the leave guard stays
      // as they are for manual review, and the run is not an error. Matched on the RPC's own fixed text.
      if (error.code === 'P0001' && error.message === APPLY_AWOL_STORE_CLOSED) {
        skippedClosedStore++
        console.warn('[awol-sweep] flip skipped, the guard\'s store has closed', { guardId: t.guardId })
        continue
      }
      errors++
      console.error('[awol-sweep] flip failed', { guardId: t.guardId, code: error.code, error })
      continue
    }
    if (!newId) continue // RPC skipped (TOCTOU — status moved on between fetch and flip)
    flipped++

    // Notify (daily=true; backfill=false → retroactive "you're AWOL" with
    // weeks-stale dates would alarm). A notification failure never undoes the
    // committed flip (notifyAwolFlip swallows its own errors).
    if (notify) {
      const g = empFullById.get(t.guardId)
      if (g) {
        const { guardChannel } = await notifyAwolFlip({
          guard: { id: g.id, user_id: g.user_id, email: g.email, full_name: g.full_name, guard_code: g.guard_code },
          leave: t.leave,
          start: t.start,
          end: t.end,
          detachmentId: t.detachmentId ?? g.detachment_id ?? null,
        })
        if (guardChannel === 'none') couldNotNotify.push({ guardId: t.guardId, name: g.full_name ?? '(unnamed)' })
      }
    }
  }

  if (couldNotNotify.length) {
    console.warn('[awol-sweep] flipped guard(s) had no app/email channel — supervisor told to phone', { count: couldNotNotify.length, guards: couldNotNotify })
  }

  return { flipped, errors, skippedClosedStore, ...base, couldNotNotify }
}
