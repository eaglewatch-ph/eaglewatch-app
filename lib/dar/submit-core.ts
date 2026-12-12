// lib/dar/submit-core.ts
//
// The DAR submit engine, with NO authorization gate of its own.
//
// Two thin `'use server'` wrappers call it and each brings its own gate:
//   - app/dashboard/admin/manhour/dar/[detachment_id]/[date]/actions.ts
//     submitDAR         → requireAdmin() + requireSectionEdit('manhour')
//   - lib/dar/submit-actions.ts
//     submitDarForDate  → requireSupervisorCoverageOrAdmin() + periodLockState()
//                         + gate('field_report_submit')
//
// It is deliberately NOT a 'use server' module: exporting this from one would
// mint an unauthenticated POST endpoint that writes dar_entries for any
// detachment. Keep every export here plain — the gate lives at the call site.
import 'server-only'
import type { SupabaseClient } from '@supabase/supabase-js'
import { logAuditEvent, AUDIT_ACTIONS } from '@/lib/audit-log'
import { notifyAdmins } from '@/lib/notifications/admin-notify'
import { factsToPayload } from '@/lib/notifications/facts'
import { coverageSnapshot } from '@/lib/notifications/coverage-snapshot'
import { lookupEmployeeName, lookupDetachmentName } from '@/lib/notifications/facts-lookup'
import type { DarStatusCode } from '@/lib/dar/status-codes'
import { authorizedGdsForDate, idofSourceForDate, staticGdsWithTemp } from '@/app/dashboard/admin/master-lists/stores/duty-utils'
import { overlongTimesMessage } from '@/lib/dar/precheck'
import { phtDow, canonicalIsoTimestamp, normalizeShiftTimesForSave, endsBeforeStart, exceedsStorableHours } from '@/lib/dar/pht-time'
import { isLate, minutesToDeadline } from '@/lib/dar/deadline'
import {
  planFromRows, isFromSchedule, SCHEDULE_DETACHMENT_COLUMNS, SCHEDULE_POST_COLUMNS,
  type SchedulePlan,
} from '@/lib/dar/schedule-plan'
import { darWriteErrorMessage, withDeadlockRetry } from '@/lib/dar/db-error'
import {
  findDuplicateGuardSlots,
  duplicateWithinReportMessage,
  isDarClaimRefusal,
  loadExistingGuardClaims,
  loadGuardNames,
} from '@/lib/dar/duplicate-guard'
import { claimRefusalMessage, claimRefusalMessageFromDb, notifyMoveRefusedClosedPeriod, type ClaimAttempt } from '@/lib/dar/claim-clash-record'
import { createAdminClient, hasAdminClient } from '@/lib/supabase/admin'
import { insertSupervisorShortfallNotifications } from '@/lib/dar/shortfall-notify'
import { DAR_NARRATIVE_FIELDS } from '@/lib/ai-grammar/config'
import { loadReportClosedHolds } from '@/lib/dar/closed-cell-holds'
import type { HeldGuard } from '@/lib/dar/closed-hold-text'

export type DarRowInput = {
  post_id: string
  shift: 'DS' | 'NS'
  guard_id: string | null
  status_code: DarStatusCode | string
  time_in: string | null
  time_out: string | null
  unmanned_reason: string | null
  photo_urls: string[]
  notes: string | null
}
export type HandoverInput = { shift: 'DS' | 'NS'; notes: string }

export type DarSubmitInput = {
  detachmentId: string
  workDate: string
  rows: DarRowInput[]
  handover: HandoverInput[]
  /**
   * When submit fires past the detachment's PHT deadline, the client wraps
   * the submit in LateReasonPrompt and forwards the user-provided reason. The
   * server re-computes late-ness from the deadline + now() and stamps
   * is_late + late_reason on every row of the submission.
   */
  lateReason?: string | null
}

/** One written row, echoed back so a client can refresh its optimistic locks
 *  without a full reload. */
export type SubmittedRowRef = {
  id: string
  post_id: string
  shift: 'DS' | 'NS'
  updated_at: string
}

export type PerformDarSubmitResult =
  | {
      ok: true; rows: SubmittedRowRef[]; signedAt: string; isLate: boolean; minutesLate: number
      /** The report is filed, but its handover notes did not save: the caller says so and the filer adds them again. */
      handoverFailed?: true
      /** The report is filed, but these guards are held for the office: their time belongs to a site whose payroll for the day is closed (#2968). */
      held?: HeldGuard[]
    }
  | { ok?: false; error: string }

/**
 * Resolve the authenticated user's `employees.id` (if any). Used to populate
 * `dar_entries.signed_by_supervisor_id` and `dar_handover_notes.supervisor_id`,
 * both of which FK to `employees(id)` — passing the raw `auth.uid()` would
 * fail the FK for admins who aren't also supervisor employees. Returns null
 * when no matching employee row exists (the FK columns are nullable).
 */
export async function resolveEmployeeId(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  supabase: any,
  userId: string,
): Promise<string | null> {
  const { data } = await supabase
    .from('employees')
    .select('id')
    .or(`user_id.eq.${userId},linked_user_ids.cs.{${userId}}`)
    .limit(1)
    .maybeSingle()
  return data?.id ?? null
}

/**
 * Shape one upsert payload per input row. Pure — unit-tested in
 * submit-core.test.ts.
 *
 * `signedAt` is passed in (not computed per row) so every row of one
 * submission carries the identical timestamp: the client reads it back as
 * THE submission time, and `listDarRows` takes max(signed_at) per detachment.
 *
 * `time_in` / `time_out` are pushed through `normalizeTimeForSave` HERE, at the
 * single choke point every write path shares (admin `saveDARDraft`, admin
 * `submitDAR` and supervisor `submitDarForDate` all build their payload with
 * this function). A roster cell that is still holding its schedule pre-fill
 * carries a bare `'HH:MM'` — `detachments.duty_*` are `time` columns — and a
 * bare time hitting the `timestamptz` column is a raw `22007` in the
 * supervisor's face, which is exactly how DAR filing was blocked at every site
 * with duty windows configured. The helper is idempotent: an already-ISO value
 * passes through, so the admin form normalising a second time costs nothing.
 *
 * `schedule` carries the duty windows so each row can be stamped
 * `time_from_schedule` — §5.9. It is derived here rather than sent by the
 * client because it is an evidence claim (see lib/dar/schedule-match.ts).
 * Omitting it stamps false, which is only correct for a caller that cannot
 * reach `dtr_entries`; every path that can, passes it.
 */
export function buildRows(
  input: Pick<DarSubmitInput, 'detachmentId' | 'workDate' | 'rows' | 'lateReason'>,
  mode: 'draft' | 'submitted' | 'amended',
  signedBy: string | null,
  nameById: Map<string, string> = new Map(),
  lateFlag: boolean = false,
  signedAt: string = new Date().toISOString(),
  schedule: SchedulePlan | null = null,
) {
  return input.rows.map(r => {
    const t = normalizeShiftTimesForSave(r.time_in, r.time_out, input.workDate)
    return {
    detachment_id: input.detachmentId,
    post_id: r.post_id,
    work_date: input.workDate,
    shift: r.shift,
    guard_id: r.guard_id,
    status_code: r.status_code,
    time_in: t.timeIn,
    time_out: t.timeOut,
    photo_urls: r.photo_urls,
    notes: r.notes,
    unmanned_reason: r.guard_id == null && mode !== 'draft' ? (r.unmanned_reason ?? null) : null,
    signed_by_supervisor_id: mode === 'draft' ? null : signedBy,
    signed_at: mode === 'draft' ? null : signedAt,
    draft_or_submitted: mode,
    post_name_at_submit: nameById.get(r.post_id) ?? null,
    // Late detection — the caller re-computes from the detachment's deadline so
    // the client-claimed flag cannot be forged. Applied to every row of the
    // submission, not the cell that crossed the boundary, so the dashboard's
    // is_late chip surfaces consistently.
    is_late: mode !== 'draft' ? lateFlag : false,
    late_reason: mode !== 'draft' && lateFlag ? (input.lateReason ?? null) : null,
    // §5.9 — these times are the post's prescribed window, not something
    // anyone watched. Measured against the NORMALISED pair, so a bare 'HH:MM'
    // pre-fill and the ISO instant it becomes are judged the same way.
    time_from_schedule: schedule
      ? isFromSchedule(schedule, {
          postId: r.post_id, shift: r.shift,
          timeIn: t.timeIn, timeOut: t.timeOut, workDate: input.workDate,
        })
      : false,
    }
  })
}

/**
 * Submits a full DAR for one (detachment, date). Upserts every row in
 * `input.rows` keyed by (detachment, date, post, shift); the
 * upsert_dtr_from_dar trigger propagates each row to dtr_entries.
 *
 * Concurrency: last-writer-wins on overlapping (detachment, date, post, shift)
 * keys. Two people submitting the same date simultaneously is rare in practice
 * (the UI funnels to one operator per detachment) and the trigger runs per-row
 * so dtr_entries stays consistent — but the per-row `unmanned_reason` /
 * `notes` could be overwritten.
 */
export async function performDarSubmit(args: {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  supabase: SupabaseClient | any
  input: DarSubmitInput
  signerEmployeeId: string | null
  /** Merged into the dar.submit audit metadata (e.g. { via: 'supervisor_portal', role }). */
  auditMetadata?: Record<string, unknown>
  /** The signed-in user (auth id), stored on a recorded double-claim clash so the office can tell the blocked supervisor. */
  attemptedBy?: string | null
  /** The writer is an admin: a refused move (EWT04) then names the Allow button instead of "call the office". */
  isAdmin?: boolean
}): Promise<PerformDarSubmitResult> {
  const { supabase, input, signerEmployeeId } = args
  const attemptedBy = args.attemptedBy ?? null

  // ── Type A re-validation (server-side IDOF vs permanent posts) ───────────
  // Fetch IDOF entries + pool posts + detachment static counts in parallel.
  // The detachment row is needed for the no-IDOF fallback so the server check
  // matches the page's fallback — otherwise the client Submit looks enabled
  // but the server rejects.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const [{ data: idofs }, { data: poolPosts }, { data: detRow }, { data: statusCodes }] = await Promise.all([
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (supabase as any).from('idof_entries').select('*').eq('detachment_id', input.detachmentId),
    // No is_active filter — a resubmit/amend that touches a historical
    // (deactivated) post's row still needs a name for post_name_at_submit and
    // error messages. visiblePerm/visibleTotal below re-add the is_active
    // gate for the Type A/B counting logic, which must stay active-only.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (supabase as any).from('detachment_posts')
      .select(`id, shift_filter, post_type, days_active, is_active, post_name, ${SCHEDULE_POST_COLUMNS}`)
      .eq('detachment_id', input.detachmentId),
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (supabase as any).from('detachments')
      .select(`ds_count, ns_count, dar_submit_deadline_minutes, ${SCHEDULE_DETACHMENT_COLUMNS}`)
      .eq('id', input.detachmentId).maybeSingle(),
    // The AUTHORITY on which codes produce a `present` dtr_entries row (16
    // rows). `isPresentCode` in lib/dar/status-codes.ts is only the render-side
    // mirror; the "present rows need a time in" gate below must not be able to
    // drift from what upsert_dtr_from_dar() actually reads.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (supabase as any).from('dar_status_codes').select('code, counts_as_present, propagates_to_dtr'),
  ])

  // Late detection: re-compute server-side so the client can't forge the flag.
  // A nullable / 0 deadline column means no enforcement.
  // The duty windows do double duty: they anchor the deadline (§5.10 — it is
  // minutes after the last shift ENDS, not minutes past the work date's
  // midnight) and they are the schedule a row's times are matched against
  // (§5.9). Both come off rows this function already fetches.
  const schedule = planFromRows(detRow, poolPosts)

  const deadlineMin = (detRow as { dar_submit_deadline_minutes?: number | null } | null)?.dar_submit_deadline_minutes
  const lateFlag = typeof deadlineMin === 'number' && deadlineMin > 0
    ? isLate(new Date(), input.workDate, deadlineMin, schedule.detachment)
    : false
  const minutesLate = lateFlag && typeof deadlineMin === 'number'
    ? -minutesToDeadline(new Date(), input.workDate, deadlineMin, schedule.detachment)
    : 0

  const todayDow = phtDow(input.workDate)

  // idofCovers: per-STORE source rule (CLAUDE.md invariant #3) — true once the store carries a PERMANENT IDOF,
  // except for a work date before its first permanent IDOF starts (idofSourceForDate); must match the DAR pages. An ended
  // permanent IDOF keeps reading 0 from the ledger.
  const idofCovers = idofSourceForDate(idofs ?? [], input.workDate)

  // Permanent authorized counts. A store with no permanent IDOF, or a date before its first permanent IDOF, falls back to
  // legacy detachments.ds_count/ns_count — the same fallback the DAR pages render.
  const dsStaticCount = (detRow?.ds_count as number | null) ?? 0
  const nsStaticCount = (detRow?.ns_count as number | null) ?? 0
  const dsPerm = idofCovers
    ? authorizedGdsForDate(idofs ?? [], input.workDate, 'day', 'permanent')
    : dsStaticCount
  const nsPerm = idofCovers
    ? authorizedGdsForDate(idofs ?? [], input.workDate, 'night', 'permanent')
    : nsStaticCount

  // How many active permanent posts are visible for each shift on this DOW.
  // is_active is explicit here (not implied by the query) because poolPosts
  // now includes inactive posts too — see the query comment above.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const visiblePerm = (shift: 'DS' | 'NS') => (poolPosts ?? []).filter((p: any) =>
    p.is_active
    && p.post_type === 'permanent'
    && (p.days_active ?? []).includes(todayDow)
    && [shift, 'BOTH'].includes(p.shift_filter)
  ).length

  if (visiblePerm('DS') > dsPerm) {
    void logAuditEvent({
      action: AUDIT_ACTIONS.dar.overshoot_blocked,
      resourceType: 'detachments',
      resourceId: input.detachmentId,
      metadata: { work_date: input.workDate, shift: 'DS', visible_perm: visiblePerm('DS'), idof_perm: dsPerm, idof_covers: idofCovers },
    }).catch(() => {})
    return { error: `Pool has ${visiblePerm('DS')} permanent DS posts but IDOF authorizes ${dsPerm} for this DOW. Reconcile via Posts or IDOF.` }
  }
  if (visiblePerm('NS') > nsPerm) {
    void logAuditEvent({
      action: AUDIT_ACTIONS.dar.overshoot_blocked,
      resourceType: 'detachments',
      resourceId: input.detachmentId,
      metadata: { work_date: input.workDate, shift: 'NS', visible_perm: visiblePerm('NS'), idof_perm: nsPerm, idof_covers: idofCovers },
    }).catch(() => {})
    return { error: `Pool has ${visiblePerm('NS')} permanent NS posts but IDOF authorizes ${nsPerm} for this DOW. Reconcile via Posts or IDOF.` }
  }

  // ── Build post_name snapshot map ─────────────────────────────────────────
  const nameById = new Map<string, string>(
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (poolPosts ?? []).map((p: any) => [p.id, p.post_name as string])
  )

  const signedAt = new Date().toISOString()
  // A submitted time is stored as the canonical instant the span checks below read (a non-ISO string is refused there), not the string sent.
  const rows = buildRows(input, 'submitted', signerEmployeeId, nameById, lateFlag, signedAt, schedule).map(r => ({
    ...r,
    time_in: r.time_in && (canonicalIsoTimestamp(r.time_in) ?? r.time_in),
    time_out: r.time_out && (canonicalIsoTimestamp(r.time_out) ?? r.time_out),
  }))

  // ── Row-level validation ──────────────────────────────────────────────────
  // Every row needs status_code; unmanned rows need a reason.
  for (const r of rows) {
    if (!r.status_code) return { error: `Missing status for post ${r.post_id}/${r.shift}` }
    if (r.guard_id == null && (!r.unmanned_reason || !r.unmanned_reason.trim())) {
      return { error: `Unmanned post ${nameById.get(r.post_id) ?? r.post_id} (${r.shift}) requires a reason` }
    }
  }

  // A manned row whose status counts as PRESENT but carries no time in is the
  // silent-zero path: `upsert_dtr_from_dar` needs `time_in IS NOT NULL` before
  // it writes anything, so the DAR is accepted, shows as submitted, and
  // produces no payroll row at all. That happened at every site with no duty
  // windows configured (Ayala North Exchange), where nothing pre-fills. Refuse
  // the submit and name the posts instead — the supervisor is standing on the
  // page and can either enter the time or change the status.
  //
  // time_out stays optional on purpose: a DAR filed mid-shift legitimately has
  // one, and the trigger has a time_in-only branch for exactly that.
  const presentCodes = new Set<string>(
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    ((statusCodes ?? []) as any[]).filter(c => c.counts_as_present).map(c => String(c.code)),
  )
  if (presentCodes.size > 0) {
    const noTimeIn = rows.filter(r => r.guard_id != null && presentCodes.has(String(r.status_code)) && !r.time_in)
    if (noTimeIn.length > 0) {
      const named = noTimeIn.map(r => `${nameById.get(r.post_id) ?? r.post_id} (${r.shift})`)
      const shown = named.slice(0, 5).join(', ') + (named.length > 5 ? `, +${named.length - 5} more` : '')
      return {
        error: `${noTimeIn.length} post${noTimeIn.length === 1 ? '' : 's'} marked present ${noTimeIn.length === 1 ? 'has' : 'have'} no time in: ${shown}. Enter a time in, or change the status.`,
      }
    }
  }

  // A span past numeric(5,2) hours cannot be stored; refuse it by name (a mistyped month on the time out), never credit the column maximum (#2450). Before the backwards check so a non-ISO string is not mislabelled.
  const overlong = rows.filter(r => exceedsStorableHours(r.time_in, r.time_out))
  if (overlong.length > 0) {
    return { error: overlongTimesMessage(overlong.map(r => `${nameById.get(r.post_id) ?? r.post_id} (${r.shift})`)) }
  }

  // A pair that still ends before it starts AFTER normalisation is one the
  // supervisor typed dates into themselves — the night-shift pre-fill is rolled
  // to the next day by normalizeShiftTimesForSave. `upsert_dtr_from_dar` would
  // compute a NEGATIVE hours_worked from it. Since 20260911180000 dtr_entries
  // has a CHECK that refuses one, so this is now about the MESSAGE: without it
  // the submit dies as a mapped 23514 naming nothing.
  const backwards = rows.filter(r => endsBeforeStart(r.time_in, r.time_out))
  if (backwards.length > 0) {
    const named = backwards.map(r => `${nameById.get(r.post_id) ?? r.post_id} (${r.shift})`)
    const shown = named.slice(0, 5).join(', ') + (named.length > 5 ? `, +${named.length - 5} more` : '')
    return {
      error: `${backwards.length} post${backwards.length === 1 ? '' : 's'} ${backwards.length === 1 ? 'has a' : 'have'} time out at or before the time in: ${shown}. For a night shift the time out is the NEXT day — check the date on the time out.`,
    }
  }

  // ── §5.3 duplicate guard ──────────────────────────────────────────────────
  // dtr_entries is UNIQUE(guard_id, work_date), so two signed rows naming the
  // same guard on the same date collapse into ONE payroll row, last writer
  // wins: a guard on DS *and* NS is paid 12 hours for 24 worked. The database
  // cannot state the rule (see lib/dar/duplicate-guard.ts and migration
  // 20260911180000 for why), so it is stated here, ahead of the write.
  //
  // Both probes and the name lookup use the service-role client: the submitter's
  // own session cannot SELECT another detachment's dar_entries or an employee
  // outside their scope, so an RLS-scoped probe would pass vacuously on exactly
  // the case it exists for. Degrades to the session client when no service-role
  // key is configured — narrower, never wrong.
  //
  // A `BORROWED` row claims nothing — the guard is standing a post at another
  // detachment and THAT site's DAR owns their one dtr_entries row — so it is
  // neither half of a collision (20260911200000).
  const probe = hasAdminClient() ? createAdminClient() : supabase
  const payrollCodes = ((statusCodes ?? []) as Array<{ code: string; propagates_to_dtr?: boolean }>)
    .filter(c => c.propagates_to_dtr !== false).map(c => String(c.code))
  const claimsPayroll = (code: string) => payrollCodes.length === 0 || payrollCodes.includes(code)
  const guardIdsInReport = rows
    .filter(r => claimsPayroll(String(r.status_code)))
    .map(r => r.guard_id).filter((g): g is string => !!g)
  const dupGroups = findDuplicateGuardSlots(
    rows.map(r => ({
      postId: r.post_id,
      shift: r.shift,
      guardId: r.guard_id,
      claimsPayroll: claimsPayroll(String(r.status_code)),
    })),
  )
  if (dupGroups.length > 0) {
    const nameOf = await loadGuardNames(probe, dupGroups.map(g => g.guardId))
    return {
      error: duplicateWithinReportMessage(dupGroups, nameOf, id => nameById.get(id) ?? null),
    }
  }

  // What this submit asks to claim, one entry per guard (the duplicate check above guarantees one claiming line per guard): the
  // line a refused attempt is recorded with, if the office has to sort it out.
  const claimAttempts: ClaimAttempt[] = rows
    .filter(r => r.guard_id && claimsPayroll(String(r.status_code)))
    .map(r => ({
      guardId: r.guard_id as string, detachmentId: input.detachmentId, postId: r.post_id, shift: r.shift,
      statusCode: String(r.status_code), timeIn: r.time_in ?? null, timeOut: r.time_out ?? null,
    }))

  // The same clash against rows this submit is NOT writing — a post that has
  // since left the roster, or another detachment entirely (a borrowed guard
  // filed both at home and at the site they are covering).
  if (guardIdsInReport.length > 0) {
    const submittedKeys = new Set(rows.map(r => `${r.detachment_id}|${r.post_id}|${r.shift}`))
    const claims = await loadExistingGuardClaims(probe, {
      workDate: input.workDate,
      guardIds: guardIdsInReport,
      payrollCodes,
      detachmentId: input.detachmentId,
      ignore: k => submittedKeys.has(`${k.detachmentId}|${k.postId}|${k.shift}`),
    })
    if (claims.length > 0) {
      const nameOf = await loadGuardNames(probe, claims.map(c => c.guardId))
      return {
        error: await claimRefusalMessage({
          adminClient: hasAdminClient() ? probe : null, workDate: input.workDate, claims,
          attempts: claimAttempts, attemptedBy, via: 'submit', nameOf,
        }),
      }
    }
  }

  // Upsert dar_entries; trigger upsert_dtr_from_dar propagates to dtr_entries.
  // updated_at/post_id/shift come back so a client can refresh its optimistic
  // locks in place instead of forcing a reload.
  // Rows go in sorted by guard_id (nulls last): every writer that takes the per-guard-day claim locks takes them in one order, so
  // two reports that share guards cannot deadlock each other. A deadlock that still happens (a SQL writer in the opposite order)
  // is retried once; the loser's transaction rolled back whole, so repeating the write is safe.
  const orderedRows = [...rows].sort((a, b) =>
    a.guard_id === b.guard_id ? 0 : a.guard_id == null ? 1 : b.guard_id == null ? -1 : a.guard_id < b.guard_id ? -1 : 1)
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { data: written, error } = await withDeadlockRetry(async () => await (supabase as any).from('dar_entries')
    .upsert(orderedRows, { onConflict: 'detachment_id,work_date,post_id,shift' })
    .select('id, post_id, shift, guard_id, unmanned_reason, updated_at'), 'dar-submit')
  // Invariant #7: never hand a raw Postgres message to the user. The raw error
  // is logged by the mapper so it stays recoverable from the server logs.
  if (error) {
    // The database's own refusal (a second site's claim that raced past the check above, or one the check could not see).
    if (isDarClaimRefusal(error)) {
      const submittedKeys = new Set(rows.map(r => `${r.detachment_id}|${r.post_id}|${r.shift}`))
      return {
        error: await claimRefusalMessageFromDb({
          adminClient: hasAdminClient() ? createAdminClient() : null, workDate: input.workDate,
          attempts: claimAttempts, attemptedBy, via: 'submit',
          ignore: k => submittedKeys.has(`${k.detachmentId}|${k.postId}|${k.shift}`),
        }),
      }
    }
    // The move was refused for a closed payroll period nobody has allowed yet: the admins get one generic bell per decision.
    await notifyMoveRefusedClosedPeriod(hasAdminClient() ? createAdminClient() : null, error)
    return { error: darWriteErrorMessage(error, 'performDarSubmit:dar_entries', { isAdmin: args.isAdmin === true }) }
  }

  // Upsert handover notes (only non-empty). The DAR is filed first: a refused report returned above and saved nothing, notes included. A
  // failure here comes after the report (and any guard move) committed, so it is reported as "filed, notes did not save", not as an error.
  let handoverFailed = false
  if (input.handover.length) {
    const handoverRows = input.handover
      .filter(h => h.notes.trim().length > 0)
      .map(h => ({
        detachment_id: input.detachmentId,
        work_date: input.workDate,
        shift: h.shift,
        notes: h.notes.trim(),
        supervisor_id: signerEmployeeId,
      }))
    if (handoverRows.length) {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const { error: hErr } = await (supabase as any).from('dar_handover_notes')
        .upsert(handoverRows, { onConflict: 'detachment_id,work_date,shift' })
      if (hErr) {
        darWriteErrorMessage(hErr, 'performDarSubmit:dar_handover_notes')   // logs the raw error
        handoverFailed = true
      }
    }
  }

  // The lines just written that the office is now holding (closed payroll at another site). A failed lookup shows nothing and never fails the save.
  const held = await loadReportClosedHolds(input.detachmentId, input.workDate, (written ?? []).map((r: { id: string }) => r.id))

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const unmanned = (written ?? []).filter((r: any) => r.guard_id == null)

  // ── Type B shortfall detection ──────────────────────────────────────────
  // Authorized total = permanent + temporary. With the IDOF ledger deciding, temporary is the live augmentation count.
  // In the static fallback the saved ds_count/ns_count holds the permanent number only, so the live temporary delta on
  // the work date (augmentation +, reduction −) is added on top, jointly clamped at 0 (staticGdsWithTemp) — the same
  // total the DAR pages compute. The overshoot check above still compares against dsPerm / nsPerm alone.
  const dsAuthTotal = idofCovers
    ? dsPerm + authorizedGdsForDate(idofs ?? [], input.workDate, 'day', 'temporary')
    : staticGdsWithTemp(dsStaticCount, idofs ?? [], input.workDate, 'day')
  const nsAuthTotal = idofCovers
    ? nsPerm + authorizedGdsForDate(idofs ?? [], input.workDate, 'night', 'temporary')
    : staticGdsWithTemp(nsStaticCount, idofs ?? [], input.workDate, 'night')

  // Total visible posts for each shift on this DOW (permanent + temporary).
  // is_active gate for the same reason as visiblePerm above.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const visibleTotal = (shift: 'DS' | 'NS') => (poolPosts ?? []).filter((p: any) =>
    p.is_active
    && (p.days_active ?? []).includes(todayDow)
    && [shift, 'BOTH'].includes(p.shift_filter)
  ).length

  const dsShortfall = dsAuthTotal > visibleTotal('DS')
  const nsShortfall = nsAuthTotal > visibleTotal('NS')

  // Resolve shared facts ONCE, and only when a notification will actually fire
  // (a clean submit — no unmanned cells, no shortfall — must not pay for these
  // service-role lookups).
  const needFacts = unmanned.length > 0 || dsShortfall || nsShortfall
  const [detName, supName, cov] = needFacts
    ? await Promise.all([
        lookupDetachmentName(input.detachmentId),
        lookupEmployeeName(signerEmployeeId),
        coverageSnapshot(input.detachmentId, input.workDate),
      ])
    : [undefined, undefined, null]

  // Fire admin notifications for unmanned posts (one row per unmanned cell).
  for (const u of unmanned) {
    await notifyAdmins({
      allFailed: 'queue',
      type: 'dar.unmanned_post',
      priority: 'critical',
      detachmentId: input.detachmentId,
      resourceType: 'dar_entries',
      resourceId: u.id,
      title: `Unmanned post on DAR · ${input.workDate}`,
      body: `Post ${u.post_id} (${u.shift}) was submitted unmanned. Reason: ${u.unmanned_reason ?? '—'}`,
      payload: { ...factsToPayload({ detachmentId: input.detachmentId, detachmentName: detName, supervisorName: supName, coverage: cov ?? undefined }) },
    })
  }

  // ── Type B shortfall — dual-channel notification ──────────────────────────
  if (dsShortfall || nsShortfall) {
    // resource_id is illustrative — shortfall is per (detachment, work_date),
    // not per row. The deep link in the payload goes to the DAR page.
    const firstEntryId = (written ?? [])[0]?.id ?? null

    // Fire-and-forget: the data is already committed; a dropped notification
    // must not surface as a failed submit to the user.
    try {
      await notifyAdmins({
        allFailed: 'queue',
        type: 'dar.idof_shortfall',
        priority: 'high',
        detachmentId: input.detachmentId,
        resourceType: 'dar_entries',
        resourceId: firstEntryId,
        title: `IDOF shortfall on DAR · ${input.workDate}`,
        body: `DS authorized ${dsAuthTotal}, rendered ${visibleTotal('DS')}. NS authorized ${nsAuthTotal}, rendered ${visibleTotal('NS')}.`,
        payload: {
          work_date: input.workDate,
          dar_url: `/dashboard/admin/manhour/dar/${input.detachmentId}/${input.workDate}`,
          ds_authorized: dsAuthTotal, ds_rendered: visibleTotal('DS'),
          ns_authorized: nsAuthTotal, ns_rendered: visibleTotal('NS'),
          ...factsToPayload({ detachmentId: input.detachmentId, detachmentName: detName, supervisorName: supName, coverage: cov ?? undefined }),
        },
      })

      // Supervisor notifications via the per-user `notifications` table.
      const supPayload = {
        work_date: input.workDate,
        dar_url: `/dashboard/admin/manhour/dar/${input.detachmentId}/${input.workDate}`,
        ds_authorized: dsAuthTotal, ds_rendered: visibleTotal('DS'),
        ns_authorized: nsAuthTotal, ns_rendered: visibleTotal('NS'),
        ...factsToPayload({ detachmentId: input.detachmentId, detachmentName: detName, supervisorName: supName, coverage: cov ?? undefined }),
      }

      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const { data: supervisors } = await (supabase as any).from('detachment_supervisors')
        .select('employee_id, employees(user_id, linked_user_ids)')
        .eq('detachment_id', input.detachmentId)

      const supUserIds = new Set<string>()
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      for (const sup of (supervisors ?? [])) {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const emp = (sup as any).employees
        if (emp?.user_id) supUserIds.add(emp.user_id)
        if (Array.isArray(emp?.linked_user_ids)) {
          for (const u of emp.linked_user_ids) supUserIds.add(u)
        }
      }
      // Service-role insert: `notifications` admits no user-client INSERT (20261012100100).
      await insertSupervisorShortfallNotifications(supUserIds, supPayload)
    } catch (notifyErr) {
      console.error('[performDarSubmit] shortfall notify failed', notifyErr)
    }
  }

  void logAuditEvent({
    action: AUDIT_ACTIONS.dar.submit,
    resourceType: 'dar_entries',
    resourceId: `${input.detachmentId}:${input.workDate}`,
    // Caller metadata spreads FIRST so the computed facts below are not
    // overridable by construction. Two callers share this engine, and an
    // audit trail whose row_count or is_late could be shadowed by a caller's
    // key is worse than no audit trail — it lies with authority.
    metadata: {
      ...(args.auditMetadata ?? {}),
      row_count: rows.length,
      unmanned_count: unmanned.length,
      is_late: lateFlag,
      minutes_late: minutesLate,
      late_reason: lateFlag ? (input.lateReason ?? null) : null,
    },
  }).catch(() => {})

  return {
    ok: true,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    rows: (written ?? []).map((r: any) => ({
      id: r.id as string,
      post_id: r.post_id as string,
      shift: r.shift as 'DS' | 'NS',
      updated_at: r.updated_at as string,
    })),
    signedAt,
    isLate: lateFlag,
    minutesLate,
    ...(handoverFailed ? { handoverFailed: true as const } : {}),
    ...(held.length > 0 ? { held } : {}),
  }
}

// Builds the `saved` map for ai_grammar_record_filing (spec §17.5.3) from what a
// DAR write just persisted. Keys are segmentKey shape (the same keys filing.ts
// validates): `entry_notes:<postId>:<shift>`, `unmanned_reason:<postId>:<shift>`,
// `handover_notes:<DS|NS>`.
//
// `writtenRows` is the upsert's own echo (PerformDarSubmitResult.rows): only an
// input row the write actually returned is recorded, so a row the write did not
// touch can never be claimed as saved. Values mirror buildRows' normalisation
// (unmanned_reason is cleared on a manned row).
//
// performDarSubmit skips a blank handover entry entirely — it never touches,
// and never clears, the stored note for that shift — so a blank entry records
// what is ACTUALLY stored now (`currentHandoverNotes`, read back by the caller
// after the write), never null. A non-blank entry was written trimmed.
export function buildDarGrammarSaved(
  rows: DarRowInput[],
  handover: HandoverInput[],
  writtenRows: ReadonlyArray<Pick<SubmittedRowRef, 'post_id' | 'shift'>>,
  currentHandoverNotes: Partial<Record<'DS' | 'NS', string | null>> = {},
): Record<string, string | null> {
  const [ENTRY_NOTES, UNMANNED_REASON, HANDOVER_NOTES] = DAR_NARRATIVE_FIELDS
  const written = new Set(writtenRows.map(w => `${w.post_id}:${w.shift}`))
  const saved: Record<string, string | null> = {}
  for (const r of rows) {
    const key = `${r.post_id}:${r.shift}`
    if (!written.has(key)) continue
    saved[`${ENTRY_NOTES}:${key}`] = r.notes ?? null
    saved[`${UNMANNED_REASON}:${key}`] = r.guard_id == null ? (r.unmanned_reason ?? null) : null
  }
  for (const h of handover) {
    const trimmed = h.notes ? h.notes.trim() : ''
    saved[`${HANDOVER_NOTES}:${h.shift}`] = trimmed.length > 0 ? trimmed : (currentHandoverNotes[h.shift] ?? null)
  }
  return saved
}
