// lib/critical-incidents/bulk-summary.ts
//
// One sentence per bulk run on the CI dashboard: what changed, what was
// skipped, what failed. Pure and client-safe, so the dashboard and its tests
// share the exact copy. Counts come straight from the bulk actions'
// CiBulkResult (status-transition.ts). Nothing is guessed client-side.

import {
  CI_BULK_EMAIL_CAP,
  CI_BULK_STATUS_CAP,
  type CiBulkResult,
} from './status-transition'

export type CiBulkMode = 'resolved' | 'email_sent' | 'resend' | 'reopen_unresolved' | 'reopen_resolved'
/** The three modes that open the confirm dialog (reopen runs straight from the bar). */
export type CiBulkModalMode = Extract<CiBulkMode, 'resolved' | 'email_sent' | 'resend'>
export type CiBulkSummary = { tone: 'success' | 'warning' | 'error'; message: string }

/** Same caps the server enforces, so the dialog can refuse before a round-trip. */
export function ciBulkCap(mode: CiBulkModalMode): number {
  return mode === 'resolved' ? CI_BULK_STATUS_CAP : CI_BULK_EMAIL_CAP
}

function head(mode: CiBulkMode, n: number): string {
  switch (mode) {
    case 'resolved': return `Marked ${n} resolved`
    case 'email_sent': return `Reviewed & emailed ${n}`
    case 'resend': return `Resent ${n} email${n === 1 ? '' : 's'}`
    case 'reopen_unresolved': return `Reopened ${n} → Active`
    case 'reopen_resolved': return `Reopened ${n} → Resolved`
  }
}

function failedPart(mode: CiBulkMode, n: number): string {
  // A failed review send is rolled back by the action (Task 6), so say where it is now.
  if (mode === 'email_sent') return `${n} not sent — left in Resolved & Pending Review`
  if (mode === 'resend') return `${n} failed to send`
  return `${n} could not be updated — try again`
}

export function formatCiBulkSummary(mode: CiBulkMode, res: CiBulkResult): CiBulkSummary {
  if ('error' in res) return { tone: 'error', message: res.error }
  const parts: string[] = []
  if (res.skipped > 0) parts.push(`${res.skipped} skipped (already changed)`)
  if (res.skippedNoRecipients) parts.push(`${res.skippedNoRecipients} skipped (no recipients)`)
  if (res.skippedInFlight) parts.push(`${res.skippedInFlight} skipped (an email is still being sent)`)
  if (res.failed > 0) parts.push(failedPart(mode, res.failed))
  // A send that failed AND could not be rolled back: the row may sit in Reviewed & Emailed with no email.
  if (res.rollbackFailed) parts.push(`${res.rollbackFailed} not sent and could not be moved back — check Reviewed & Emailed`)
  // A provider timeout: the email may have gone out, so say so rather than call it failed (and do not invite a retry).
  if (res.sendUnconfirmed) parts.push(`${res.sendUnconfirmed} timed out — may have been sent, check delivery before sending again`)
  if (res.notStarted?.length) parts.push(`${res.notStarted.length} not started, still selected: send again`)
  const lead = res.processed > 0 || parts.length === 0 ? [head(mode, res.processed)] : []
  return {
    tone: res.failed > 0 || res.rollbackFailed || res.sendUnconfirmed ? 'error' : parts.length > 0 ? 'warning' : 'success',
    message: [...lead, ...parts].join(' · '),
  }
}
