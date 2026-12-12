// lib/dar/deadline.ts
//
// Shared PHT-anchored deadline math. Used by:
//   - DARMobileCards / DARForm countdown banner (client side)
//   - saveDarEntry + performDarSubmit to stamp is_late
//   - dar_dashboard_metrics aggregation (server)
//
// PHT has no DST so a naive offset is safe.
//
// ── What the deadline MEANS (settled 2026-09-14, spec §5.10) ────────────────
// A DAR is due `dar_submit_deadline_minutes` after **the last shift covering
// the work date has ended** — which is what the admin field has always been
// labelled ("Minutes after end-of-shift", DetachmentForm.tsx). Until now the
// code read it as minutes past PHT midnight OF THE WORK DATE, so at the seeded
// default of 120 the deadline landed at 02:00 on the work date itself: five
// hours before the day shift starts, and a full day before a night shift ends.
// Every DAR ever filed was therefore late by construction, the LateReasonPrompt
// opened on every single submit, and the dar.late_submission alert PR4 had just
// routed to seven people would have fired every time — which is how a real
// alert gets trained into noise.
//
// Anchor resolution mirrors the SQL helper `duty_end_for_shift(det, date, shift)`
// EXACTLY, because `dar_deadline_ts()` (20260914170000) is built on that helper
// and the pg_cron deadline sweeper uses it. The two implementations must not
// drift: `__tests__/dar-deadline.test.ts` pins the shapes, and any change here
// needs the same change in the migration.
//   - DS ends at duty_ds_end on the work date.
//   - NS ends at duty_ns_end, rolled to the NEXT day when duty_ns_end is
//     earlier than duty_ns_start (the 19:00 → 07:00 shape). Needs BOTH ends
//     configured, matching duty_end_for_shift's guard.
//   - The anchor is the LATER of the two.
//   - No windows configured at all (four of six enrolled sites) falls back to
//     the end of the PHT work date, i.e. PHT midnight of the following day.
//     At the default 120 that is 02:00 the next morning, which is the reading
//     the old code accidentally implemented one day early.

import type { DetachmentDutyWindows } from '@/lib/detachment-areas/types'

const PHT_OFFSET_MS = 8 * 3600 * 1000

/** The four `time` columns on `detachments` that define a site's shift windows.
 *  Postgres serializes them as 'HH:MM:SS'; null means "not configured".
 *  Alias of the roster's own window type so the two cannot drift apart. */
export type DarDutyWindows = DetachmentDutyWindows

/** PHT midnight of `workDate`, as a UTC instant. */
function phtMidnightUtcMs(workDate: string): number {
  return new Date(workDate + 'T00:00:00Z').getTime() - PHT_OFFSET_MS
}

/** 'HH:MM' / 'HH:MM:SS' on `dateStr`, read as PHT, as a UTC instant. */
function phtInstantMs(dateStr: string, hhmmss: string): number {
  const t = hhmmss.length === 5 ? `${hhmmss}:00` : hhmmss.slice(0, 8)
  return new Date(`${dateStr}T${t}+08:00`).getTime()
}

/** Compare two 'HH:MM[:SS]' strings positionally — they are zero-padded, so
 *  lexical order is chronological order. Mirrors Postgres' `time` comparison. */
function timeLt(a: string, b: string): boolean {
  return a.slice(0, 8) < b.slice(0, 8)
}

/**
 * The instant the last shift covering `workDate` ends at this site, or PHT
 * midnight of the following day when the site has no duty windows configured.
 *
 * Mirror of SQL `greatest(duty_end_for_shift(…,'DS'), duty_end_for_shift(…,'NS'))`
 * with the same coalesce fallback. Keep the two in lockstep.
 */
export function lastShiftEndTs(workDate: string, windows: DarDutyWindows | null): Date {
  const ends: number[] = []

  if (windows?.duty_ds_end) {
    ends.push(phtInstantMs(workDate, windows.duty_ds_end))
  }
  // duty_end_for_shift requires BOTH night ends before it will answer, because
  // the rollover decision needs the start. Same guard here.
  if (windows?.duty_ns_end && windows?.duty_ns_start) {
    const rollsOver = timeLt(windows.duty_ns_end, windows.duty_ns_start)
    ends.push(phtInstantMs(workDate, windows.duty_ns_end) + (rollsOver ? 86_400_000 : 0))
  }

  if (ends.length === 0) {
    // End of the PHT work date = PHT midnight of the next day.
    return new Date(phtMidnightUtcMs(workDate) + 86_400_000)
  }
  return new Date(Math.max(...ends))
}

/**
 * When this detachment's DAR for `workDate` is due: the last shift's end plus
 * `deadlineMinutes`. workDate is 'YYYY-MM-DD' (PHT-anchored — the convention
 * across the repo, CLAUDE.md invariant #5).
 */
export function computeDeadlineTs(
  workDate: string,
  deadlineMinutes: number,
  windows: DarDutyWindows | null,
): Date {
  return new Date(lastShiftEndTs(workDate, windows).getTime() + deadlineMinutes * 60_000)
}

/** Is `now` past the deadline for this work_date + minutes config? */
export function isLate(
  now: Date,
  workDate: string,
  deadlineMinutes: number,
  windows: DarDutyWindows | null,
): boolean {
  return now.getTime() > computeDeadlineTs(workDate, deadlineMinutes, windows).getTime()
}

/** Minutes between now and the deadline. Positive = remaining, negative = past. */
export function minutesToDeadline(
  now: Date,
  workDate: string,
  deadlineMinutes: number,
  windows: DarDutyWindows | null,
): number {
  const deadline = computeDeadlineTs(workDate, deadlineMinutes, windows)
  return Math.round((deadline.getTime() - now.getTime()) / 60_000)
}

/** Human-readable countdown for the banner. Color tone for chip styling. */
export function formatCountdown(minutes: number): { text: string; tone: 'green' | 'amber' | 'red' } {
  const abs = Math.abs(minutes)
  const h = Math.floor(abs / 60)
  const m = abs % 60
  const tail = h > 0 ? `${h}h ${m}m` : `${m} min`
  if (minutes < 0) return { text: `Past deadline by ${tail}`, tone: 'red' }
  if (minutes < 60) return { text: `Deadline in ${tail}`, tone: 'amber' }
  return { text: `Deadline in ${tail}`, tone: 'green' }
}
