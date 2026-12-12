// Pure message builders for the AWOL (Unverified) auto-flip notifications.
// No imports / no server deps → unit-testable in isolation and safe to import
// from anywhere. The async fan-out (notifySupervisors + guard insert/email)
// lives in ./awol-notify.ts and consumes these.

export type GuardChannel = 'in_app' | 'email' | 'none'

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']

/** Format a YYYY-MM-DD date string as "Mon D, YYYY" — parsed lexically (no Date
 *  object) so it's timezone-free and deterministic in tests. */
export function fmtAwolDate(d?: string | null): string {
  if (!d) return '—'
  const parts = d.split('-')
  if (parts.length !== 3) return d
  const mi = Number(parts[1]) - 1
  const day = Number(parts[2])
  if (!Number.isInteger(mi) || mi < 0 || mi > 11 || !Number.isInteger(day)) return d
  return `${MONTHS[mi]} ${day}, ${parts[0]}`
}

function dateRange(start?: string | null, end?: string | null): string {
  return `${fmtAwolDate(start)} → ${fmtAwolDate(end)}`
}

export const AWOL_SUPERVISOR_TITLE = 'Guard AWOL (Unverified) — please verify'
export const AWOL_GUARD_EMAIL_SUBJECT = 'You are now AWOL (Unverified) — action required'

/** The supervisor's notice body. Appends a "phone them" line when the guard
 *  has no reachable channel (per D2 — the supervisor is the reliable backbone). */
export function buildAwolSupervisorBody(o: {
  name: string
  code: string
  leaveLabel: string
  start?: string | null
  end?: string | null
  guardChannel: GuardChannel
}): string {
  let body =
    `${o.name} (${o.code}) — original status ${o.leaveLabel}, ${dateRange(o.start, o.end)}, ` +
    `no return filed. Confirm AWOL or file Back-to-Duty.`
  if (o.guardChannel === 'none') {
    body += ' ⚠ Guard has no app login or email on file — please phone them directly.'
  }
  return body
}

/** The guard's own in-app notice body (the §D copy). */
export function buildAwolGuardBody(o: {
  leaveLabel: string
  start?: string | null
  end?: string | null
}): string {
  return (
    `You're now AWOL (Unverified). Your ${o.leaveLabel} (${dateRange(o.start, o.end)}) lapsed with ` +
    `no return or update on file. File your 3rd-day update and contact your supervisor or deployment officer.`
  )
}

/** Minimal self-contained HTML email body for the guard email-fallback path. */
export function buildAwolGuardEmailHtml(o: {
  name: string
  leaveLabel: string
  start?: string | null
  end?: string | null
}): string {
  const body = buildAwolGuardBody({ leaveLabel: o.leaveLabel, start: o.start, end: o.end })
  return (
    `<p>Hi ${escapeHtml(o.name)},</p>` +
    `<p>${escapeHtml(body)}</p>` +
    `<p style="color:#9a3412;font-weight:600">This requires your immediate attention.</p>`
  )
}

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
}
