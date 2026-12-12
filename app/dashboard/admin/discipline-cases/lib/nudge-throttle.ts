// Pure throttle for the Discipline Cases "Nudge" action on stalled IAS cases.
// Own module (no 'use server') so it is unit-testable and importable by the
// server action without server deps. Mirrors the Out-Guards tracker nudge throttle
// (app/dashboard/admin/deployment/guard-movement/tracker/nudge-throttle.ts).

/** Minimum hours between nudges for the same IAS case (PR2 brainstorm decision). */
export const DISCIPLINE_NUDGE_THROTTLE_HOURS = 12

/**
 * True when a fresh nudge is allowed: never nudged before, or the last nudge is
 * older than `throttleHours`. PHT/UTC-agnostic — compares absolute instants.
 */
export function canNudge(
  lastNudgedAtISO: string | null,
  nowISO: string,
  throttleHours: number = DISCIPLINE_NUDGE_THROTTLE_HOURS,
): boolean {
  if (!lastNudgedAtISO) return true
  const last = new Date(lastNudgedAtISO).getTime()
  const now = new Date(nowISO).getTime()
  if (Number.isNaN(last) || Number.isNaN(now)) return true
  return now - last >= throttleHours * 3_600_000
}

/** Display label for a nudge with no human actor (cron / system rows, PR3b). */
export const SYSTEM_NUDGER_LABEL = 'Eagle Watch (automated)'

/**
 * Pure relative-time label for a past nudge instant, computed against `nowMs`:
 * "just now" | "Xm ago" | "Xh ago" | "Xd ago". tz-agnostic (absolute instants);
 * "" on unparseable input. A future instant clamps to "just now".
 */
export function formatNudgedAgo(iso: string, nowMs: number): string {
  const then = new Date(iso).getTime()
  if (Number.isNaN(then)) return ''
  const sec = Math.max(0, Math.round((nowMs - then) / 1000))
  if (sec < 60) return 'just now'
  const min = Math.floor(sec / 60)
  if (min < 60) return `${min}m ago`
  const hr = Math.floor(min / 60)
  if (hr < 24) return `${hr}h ago`
  return `${Math.floor(hr / 24)}d ago`
}
