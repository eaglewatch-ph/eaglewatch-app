// lib/awol/backfill-pure.ts
// Pure, client-safe helpers for the PR5 pipeline backfill: which employee
// statuses count as "in the AWOL pipeline without necessarily having a case",
// when confirm must skip the movement, sweep source-3 selection, and the
// refresh clobber guard. NO 'server-only' import — client components use this.

export const PIPELINE_BYPASS_STATUSES = ['awol_unverified', 'awol_confirmed', 'awol_notice_sent'] as const
export type PipelineBypassStatus = (typeof PIPELINE_BYPASS_STATUSES)[number]

export function isPipelineBypassStatus(status: string | null | undefined): status is PipelineBypassStatus {
  return (PIPELINE_BYPASS_STATUSES as readonly string[]).includes(status ?? '')
}

/** confirmCore: skip submitMovement + the "post vacated" supervisor notify when
 *  the guard is already at/past awol_confirmed — the post was vacated long ago,
 *  and filing would REGRESS awol_notice_sent → awol_confirmed (desyncing
 *  employees.status from current_notice_sequence). awol_unverified still files
 *  normally and advances to awol_confirmed. */
export function shouldSkipConfirmMovement(status: string | null | undefined): boolean {
  return status === 'awol_confirmed' || status === 'awol_notice_sent'
}

export type Source3Employee = { id: string; status: string; detachment_id: string | null }

/** Sweep source 3 (`status_without_case`): adopt pipeline-status guards with no
 *  open case. Lowest priority — skips anyone a richer source (1/2) already
 *  surfaced this run, so a second same-run candidate can never silently refresh
 *  fields under the first's detection_reason label (Amendment 1).
 *
 *  Snooze (`recentlyClosedEmployeeIds`, optional): a guard whose case was closed
 *  within the grace window is skipped so a dismissed-but-not-status-corrected
 *  guard isn't re-adopted (and re-notified) every single night. The anomaly is
 *  real and persists until a movement fixes the status, so after the window the
 *  guard resurfaces on Review and pings again — a weekly reminder, not a nightly
 *  one. The /backfill workbench still lists them the whole time (manual surface
 *  unaffected). Omit the set to disable the snooze (re-adopt everyone). */
export function selectStatusWithoutCaseCandidates(input: {
  employees: Source3Employee[]
  openCaseEmployeeIds: ReadonlySet<string>
  alreadyCandidateIds: ReadonlySet<string>
  recentlyClosedEmployeeIds?: ReadonlySet<string>
}): { employeeId: string; detachmentId: string | null }[] {
  const out: { employeeId: string; detachmentId: string | null }[] = []
  for (const e of input.employees) {
    if (!isPipelineBypassStatus(e.status)) continue
    if (input.openCaseEmployeeIds.has(e.id)) continue
    if (input.alreadyCandidateIds.has(e.id)) continue
    if (input.recentlyClosedEmployeeIds?.has(e.id)) continue
    out.push({ employeeId: e.id, detachmentId: e.detachment_id ?? null })
  }
  return out
}

/** Sweep source 3, step two: turn the adopted guards plus their strict last-present-date read into candidate rows.
 *  A guard whose attendance read failed (`failedIds`) is NOT a candidate this night: opening it would store no
 *  last-duty date and read as "no attendance" although the record has one (#3369). It is returned in `skippedIds`
 *  so the sweep can log it; the next night retries. A guard whose read succeeded with no present row is still a
 *  candidate with `lastDuty: null`. */
export function buildStatusWithoutCaseCandidates(
  adopt: { employeeId: string; detachmentId: string | null }[],
  latest: { dates: ReadonlyMap<string, string>; failedIds: readonly string[] },
): {
  candidates: { employeeId: string; detachmentId: string | null; lastDuty: string | null; detectionReason: 'status_without_case' }[]
  skippedIds: string[]
} {
  const failed = new Set(latest.failedIds)
  const candidates = []
  const skippedIds: string[] = []
  for (const a of adopt) {
    if (failed.has(a.employeeId)) {
      skippedIds.push(a.employeeId)
      continue
    }
    candidates.push({
      employeeId: a.employeeId,
      detachmentId: a.detachmentId,
      lastDuty: latest.dates.get(a.employeeId) ?? null,
      detectionReason: 'status_without_case' as const,
    })
  }
  return { candidates, skippedIds }
}

/** Refresh clobber guard: a null-deriving candidate (source 3 with no DTR data)
 *  must not wipe an owner-entered last_duty_date. A non-null candidate date
 *  still wins — sources 1/2 always compute non-null, so their behavior is
 *  unchanged; the rare source-2-over-source-3 overwrite is the documented,
 *  accepted residual (spec Part 2). */
export function resolveRefreshedLastDuty(
  candidateLastDuty: string | null,
  existingLastDuty: string | null,
): string | null {
  return candidateLastDuty ?? existingLastDuty
}

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/

/** Backfill commit / last-duty edit: validate a 'YYYY-MM-DD' PHT date string.
 *  null is allowed for backfill rows (case born no_attendance). Both checks
 *  matter: '2026-13-40' matches the regex shape but Date.parse returns NaN. */
export function validateBackfillDate(
  lastDutyDate: string | null,
  today: string,
): { ok: true } | { ok: false; error: string } {
  if (lastDutyDate === null) return { ok: true }
  if (!DATE_RE.test(lastDutyDate) || Number.isNaN(Date.parse(lastDutyDate + 'T00:00:00Z'))) {
    return { ok: false, error: 'Enter a valid date (YYYY-MM-DD).' }
  }
  if (lastDutyDate > today) return { ok: false, error: 'Last duty date cannot be in the future.' }
  return { ok: true }
}
