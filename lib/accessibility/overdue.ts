// Pure helpers for the Accessibility admin surface (management-reorg PR4).
// No imports with server deps — unit-tested + safe for any bundle.
import { phtDayBoundsUtc } from '@/lib/datetime/pht'
import { LOGIN_GATE_SHIPPED_ON } from './config'

export const ACCESSIBILITY_CYCLE_DAYS = 15
export const NUDGE_THROTTLE_HOURS = 24
export const NUDGE_KIND = 'accessibility_overdue_nudge'
export const DIGEST_KIND = 'accessibility.overdue_digest'

const DAY_MS = 24 * 60 * 60 * 1000
const CYCLE_MS = ACCESSIBILITY_CYCLE_DAYS * DAY_MS

/** Overdue = never submitted, unparseable, or older than 15 days.
 *  Mirrors middleware.ts:needsAccessibilityReport (strict `>` on the window). */
export function isOverdue(lastIso: string | null, nowMs: number): boolean {
  if (!lastIso) return true
  const last = Date.parse(lastIso)
  if (Number.isNaN(last)) return true
  return nowMs - last > CYCLE_MS
}

/** Whole days past the 15-day deadline (min 1). null when never submitted or not overdue. */
export function daysOverdue(lastIso: string | null, nowMs: number): number | null {
  if (!lastIso) return null
  const last = Date.parse(lastIso)
  if (Number.isNaN(last)) return null
  const over = nowMs - last - CYCLE_MS
  if (over <= 0) return null
  return Math.max(1, Math.floor(over / DAY_MS))
}

/** The instant the 15-day cycle of a confirmation ran out (last + 15 days): a guard is overdue strictly AFTER it (isOverdue), and
 *  daysOverdue counts whole days from it (but never less than 1, so a cycle that ran out earlier today still reads 1). null when never confirmed / unparseable. */
export function cycleEndsAt(lastIso: string | null): string | null {
  if (!lastIso) return null
  const last = Date.parse(lastIso)
  if (Number.isNaN(last)) return null
  return new Date(last + CYCLE_MS).toISOString()
}

/** The one-line reason shown under "Last signed in" on a Never submitted row, and as the Reason in the chase PDF / Excel: tells staff whether the guard
 *  ever got in since the form started, to choose between "help them sign in" and "remind them to finish". A recorded app visit counts as a login
 *  whatever the sign-in read said; a sign-in that could not be read is unknown, never "hasn't logged in". */
export function neverSubmittedHint(r: { lastSignInAt: string | null; lastSeenAt: string | null; lastSignInUnknown: boolean }): string {
  const since = Date.parse(phtDayBoundsUtc(LOGIN_GATE_SHIPPED_ON).gteUtc)
  const onOrAfter = (iso: string | null) => !!iso && Date.parse(iso) >= since
  if (onOrAfter(r.lastSignInAt) || onOrAfter(r.lastSeenAt)) return "Logged in, didn't finish the form"
  if (r.lastSignInUnknown) return 'Sign-in unknown'
  return "Hasn't logged in since the form started"
}

/** Pure 24h throttle — mirrors app/dashboard/admin/discipline-cases/lib/nudge-throttle.ts:canNudge. */
export function canNudge(lastNudgedIso: string | null, nowIso: string): boolean {
  if (!lastNudgedIso) return true
  const last = Date.parse(lastNudgedIso)
  const now = Date.parse(nowIso)
  if (Number.isNaN(last) || Number.isNaN(now)) return true
  return now - last >= NUDGE_THROTTLE_HOURS * 3_600_000
}

export type NudgeCandidate = {
  userId: string              // representative account (one candidate per guard)
  allUserIds?: string[]       // every linked account — in-app/email fan-out target
  label: string
  lastNudgedIso: string | null // newest nudge across the guard's accounts
}
export type NudgeSkip = { id: string; reason: string; label?: string }

/** Split candidates into send/skip on the 24h throttle only.
 *  Mandatory kind — no per-user opt-out, no override. */
export function partitionNudges(
  candidates: NudgeCandidate[], nowMs: number,
): { send: NudgeCandidate[]; skipped: NudgeSkip[] } {
  const nowIso = new Date(nowMs).toISOString()
  const send: NudgeCandidate[] = []
  const skipped: NudgeSkip[] = []
  for (const c of candidates) {
    if (canNudge(c.lastNudgedIso, nowIso)) send.push(c)
    else skipped.push({ id: c.userId, label: c.label, reason: 'Nudged recently (within 24h)' })
  }
  return { send, skipped }
}

/** Human "3h ago" for the per-row throttle response. */
export function nudgedAgo(lastNudgedIso: string, nowMs: number): string {
  const h = Math.floor((nowMs - Date.parse(lastNudgedIso)) / 3_600_000)
  if (Number.isNaN(h)) return 'recently'
  if (h < 1) return 'less than an hour ago'
  return `${h}h ago`
}

/** Group nudged guards per detachment for the supervisor digest.
 *  Null detachment → excluded (those users get the personal nudge only). */
export function groupByDetachment<T extends { detachmentId: string | null }>(
  rows: T[],
): Map<string, T[]> {
  const m = new Map<string, T[]>()
  for (const r of rows) {
    if (!r.detachmentId) continue
    const list = m.get(r.detachmentId)
    if (list) list.push(r)
    else m.set(r.detachmentId, [r])
  }
  return m
}

const DIGEST_NAME_CAP = 10

/** Title/body for the per-detachment supervisor digest. */
export function digestCopy(guardNames: string[]): { title: string; body: string } {
  const n = guardNames.length
  const title = n === 1
    ? '1 guard overdue on accessibility report'
    : `${n} guards overdue on accessibility reports`
  const shown = guardNames.slice(0, DIGEST_NAME_CAP)
  const extra = n - shown.length
  const body =
    `The following guard${n === 1 ? ' is' : 's are'} overdue on their ${ACCESSIBILITY_CYCLE_DAYS}-day accessibility ` +
    `profile confirmation and ${n === 1 ? 'was' : 'were'} just reminded in-app: ` +
    shown.join(', ') + (extra > 0 ? ` +${extra} more` : '') +
    '. Please remind them in person to file at their next duty.'
  return { title, body }
}

/** Reduce notification rows to the latest created_at per recipient. */
export function latestByRecipient(
  rows: Array<{ recipient_id: string; created_at: string }>,
): Map<string, string> {
  const m = new Map<string, string>()
  for (const r of rows) {
    const prev = m.get(r.recipient_id)
    if (!prev || r.created_at > prev) m.set(r.recipient_id, r.created_at)
  }
  return m
}
