// lib/employees/documents-pure.ts
// Pure date/expiry/reminder helpers — no I/O, no React. Unit-tested.

/** Whole days between two YYYY-MM-DD dates (b - a). Noon-pinned for DST-free stability. */
export function daysBetween(a: string, b: string): number {
  if (!a || !b) return 0
  const da = Date.parse(a + 'T12:00:00Z')
  const db = Date.parse(b + 'T12:00:00Z')
  return Math.round((db - da) / 86_400_000)
}

/** issue date + N months as YYYY-MM-DD, clamping to the target month's last day. Null when no validity. */
export function expiryFromIssue(issue: string, validityMonths: number | null): string | null {
  if (!issue || validityMonths == null) return null
  const [y, m, d] = issue.split('-').map(Number)
  if (!y || !m || !d) return null
  const target = new Date(Date.UTC(y, m - 1 + validityMonths, 1, 12))
  const lastDay = new Date(Date.UTC(target.getUTCFullYear(), target.getUTCMonth() + 1, 0, 12)).getUTCDate()
  const day = Math.min(d, lastDay)
  const mm = String(target.getUTCMonth() + 1).padStart(2, '0')
  const dd = String(day).padStart(2, '0')
  return `${target.getUTCFullYear()}-${mm}-${dd}`
}

export type ExpiryBucket = 'expired' | 'critical' | 'warning' | 'ok'

/** Bucket an expiry vs today (YYYY-MM-DD). expired<0, critical<=30, warning<=90, else ok. */
export function expiryBucket(expiry: string | null, today: string): ExpiryBucket | null {
  if (!expiry) return null
  const d = daysBetween(today, expiry)
  if (d < 0) return 'expired'
  if (d <= 30) return 'critical'
  if (d <= 90) return 'warning'
  return 'ok'
}

/** Tiers (days-before-expiry) newly crossed and not yet in `fired`. Adds -1 (expired) once on lapse. */
export function crossedReminderTiers(
  expiry: string | null,
  today: string,
  reminderDays: number[],
  fired: number[],
): number[] {
  if (!expiry) return []
  const d = daysBetween(today, expiry)
  const out: number[] = []
  for (const tier of reminderDays) {
    if (d <= tier && d >= 0 && !fired.includes(tier)) out.push(tier)
  }
  if (d < 0 && !fired.includes(-1)) out.push(-1)
  return out
}

/** `document_types.key` of the Security License (LESC) type. Its expiry lives on the employee row, so a record's type
 *  cannot be changed into or out of it from the Edit dialog. */
export const SECURITY_LICENSE_DOC_KEY = 'security_license'

/** `document_types.key` of the resignation letter (#2607). Its "expiry" is the LAST WORKING DAY: it is not a document that lapses, so the expiry reminders,
 *  the guard nudge, the Records list and the paper-copy counts all leave it out (its own notices and list are the resignation records'). */
export const RESIGNATION_LETTER_DOC_KEY = 'resignation_letter'

/** The five terminal employee statuses (the set the database's epoch trigger and _episode_lifecycle_on_status_change use). */
export const RESIGNATION_TERMINAL_STATUSES: readonly string[] = ['resigned', 'dismissed', 'backout', 'awol_permanent', 'deceased']
