// Pure decision logic for per-client DDO email cadence. Mirrors the pause
// resolver (lib/ddo/email.ts:resolveDdoEmailPause) for the client/site cascade
// and the autogen drain rule (lib/ddo/automation.ts). tz-agnostic: callers pass
// today's PHT date string (YYYY-MM-DD).
import { dayOfMonth } from './compliance'

/** Default email day when a cadence-enabled client/site has no day set. */
export const DDO_EMAIL_DAY_DEFAULT = 1

/** Resolve the per-detachment auto-email cadence. Precedence mirrors pause:
 *  the site override wins over the client default.
 *  - enabled: site value if set (true/false), else the client value (client default = false)
 *  - day:     site day if set, else client day, else DDO_EMAIL_DAY_DEFAULT */
export function resolveDdoEmailCadence(opts: {
  clientEnabled: boolean
  clientDay: number | null
  detEnabled: boolean | null
  detDay: number | null
}): { enabled: boolean; day: number } {
  const enabled = opts.detEnabled ?? opts.clientEnabled
  const day = opts.detDay ?? opts.clientDay ?? DDO_EMAIL_DAY_DEFAULT
  return { enabled, day }
}

/** Days in the calendar month of a YYYY-MM-DD PHT date string. */
export function daysInMonthOf(today: string): number {
  const [y, m] = today.split('-').map(Number) // m is 1-based
  return new Date(Date.UTC(y, m, 0)).getUTCDate()
}

/** Clamp a 1-31 day to the month's length (so day 31 fires on Feb 28 / Apr 30). */
export function clampEmailDay(day: number, today: string): number {
  return Math.min(day, daysInMonthOf(today))
}

/** True when today (PHT) is on/after the (clamped) email day. The ">=" plus the
 *  caller's "not sent this month" gate make cadence self-healing: a missed 6h
 *  window / short month / mid-month enable still gets caught up. */
export function isCadenceDueToday(opts: { today: string; resolvedDay: number }): boolean {
  return dayOfMonth(opts.today) >= clampEmailDay(opts.resolvedDay, opts.today)
}

/** Parse a day-of-month form input: blank/invalid → null (inherit); else 1-31. */
export function parseEmailDayInput(raw: string | null | undefined): number | null {
  const s = (raw ?? '').trim()
  if (s === '') return null
  const n = Math.round(Number(s))
  if (!Number.isFinite(n)) return null
  return n >= 1 && n <= 31 ? n : null
}

/** Minimal row shape selectCadenceTargets consumes (DdoDashboardRow is a superset). */
export type CadenceTargetRow = {
  detachmentId: string
  autoEmailEnabled: boolean // resolved (client/site)
  emailDay: number          // resolved
  emailPaused: boolean      // resolved client/site pause (EXCLUDES the global switch)
  hasCurrentDdo: boolean
  lastEmailStatus: string | null // current DDO's last_email_status
}

/** Pure cron core: pick the sites to auto-email today, capped. A site qualifies
 *  when the global master is on, cadence resolves enabled, it is NOT paused
 *  (global OR client/site), it is due today, and its current-month DDO has not
 *  been sent yet ('sent' drops it; null/'failed'/missing keep it → send/retry/gen). */
export function selectCadenceTargets<T extends CadenceTargetRow>(
  rows: T[],
  opts: { today: string; masterOn: boolean; globalPaused: boolean; cap: number },
): T[] {
  if (!opts.masterOn) return []
  const due = rows.filter((r) =>
    r.autoEmailEnabled &&
    !(opts.globalPaused || r.emailPaused) &&
    isCadenceDueToday({ today: opts.today, resolvedDay: r.emailDay }) &&
    r.lastEmailStatus !== 'sent',
  )
  due.sort((a, b) => (a.detachmentId < b.detachmentId ? -1 : a.detachmentId > b.detachmentId ? 1 : 0))
  return due.slice(0, Math.max(0, opts.cap))
}
