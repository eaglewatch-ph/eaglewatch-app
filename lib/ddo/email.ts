// lib/ddo/email.ts
//
// PURE helpers for the DDO email feature (PR D). No server-only imports — these
// are unit-tested and may be imported from server-only modules. The actual PDF
// render + send + DB stamp lives in lib/ddo/email-send.ts (server-only).

import { isValidEmail } from '@/lib/mcdo-stores/validation'

/** The single detachment contact email, if present and syntactically valid.
 *  Recipient = detachments.email ONLY (NOT client_email_recipients). */
export function resolveDdoEmailRecipients(detachment: { email: string | null }): string[] {
  const e = detachment.email?.trim() ?? ''
  return e && isValidEmail(e) ? [e] : []
}

/** Plain, branded email copy for a DDO PDF send. */
export function buildDdoEmailContent(opts: {
  detachmentName: string
  periodLabel: string
  ddoNo: string
}): { subject: string; html: string } {
  const name = opts.detachmentName || 'detachment'
  const subject = `Duty Detail Order — ${name} (${opts.periodLabel})`
  const html = `
    <div style="font-family:Arial,Helvetica,sans-serif;font-size:14px;color:#111;line-height:1.5">
      <p>Good day,</p>
      <p>Please find attached the <strong>Duty Detail Order</strong> for
         <strong>${escapeHtml(name)}</strong> covering <strong>${escapeHtml(opts.periodLabel)}</strong>.</p>
      <p>DDO No.: <strong>${escapeHtml(opts.ddoNo)}</strong></p>
      <p style="margin-top:16px">Thank you,<br/>Eagle Watch Security &amp; Allied Services</p>
      <p style="font-size:12px;color:#777">This is an automated message. Please do not reply to this address.</p>
    </div>`
  return { subject, html }
}

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;')
}

/** Resolve the DDO-email pause for one detachment. Precedence: global > site >
 *  client. A site `false` force-sends even under a paused client; site `null`
 *  inherits the client. */
export function resolveDdoEmailPause(opts: {
  globalPaused: boolean
  clientPaused: boolean | null
  detachmentPaused: boolean | null
}): { paused: boolean; reason: 'global' | 'client' | 'detachment' | null } {
  if (opts.globalPaused) return { paused: true, reason: 'global' }
  if (opts.detachmentPaused === true) return { paused: true, reason: 'detachment' }
  if (opts.detachmentPaused === false) return { paused: false, reason: null }
  if (opts.clientPaused === true) return { paused: true, reason: 'client' }
  return { paused: false, reason: null }
}

/** Per-DDO outcome of an email attempt. */
export type DdoEmailResult =
  | { detachmentId: string; ddoId: string; status: 'sent'; to: string[] }
  | { detachmentId: string; ddoId: string; status: 'disabled'; to: string[] }
  | { detachmentId: string; ddoId: string; status: 'no_recipient' }
  | { detachmentId: string; ddoId: string; status: 'paused'; reason: 'global' | 'client' | 'detachment' }
  | { detachmentId: string; ddoId: string; status: 'failed'; error: string }

export type DdoEmailSummary = {
  sent: number
  noRecipient: number
  disabled: number
  pausedCount: number
  pausedByClient: number
  pausedBySite: number
  failed: { detachmentId: string; error: string }[]
}

/** Pure reducer over per-DDO email outcomes → a UI-facing summary. */
export function summarizeDdoEmailResults(results: DdoEmailResult[]): DdoEmailSummary {
  const summary: DdoEmailSummary = {
    sent: 0, noRecipient: 0, disabled: 0, pausedCount: 0, pausedByClient: 0, pausedBySite: 0, failed: [],
  }
  for (const r of results) {
    switch (r.status) {
      case 'sent': summary.sent++; break
      case 'no_recipient': summary.noRecipient++; break
      case 'disabled': summary.disabled++; break
      case 'paused':
        summary.pausedCount++
        if (r.reason === 'client') summary.pausedByClient++
        else if (r.reason === 'detachment') summary.pausedBySite++ // 'detachment' → site, to match the UI label
        break
      case 'failed': summary.failed.push({ detachmentId: r.detachmentId, error: r.error }); break
      default:
        // Exhaustiveness guard: a new DdoEmailResult variant added without a case
        // above becomes a compile error here (no runtime cost).
        r satisfies never
    }
  }
  return summary
}
