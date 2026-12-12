// lib/deployment-soundoff/email-batch.ts
//
// Per-sweep-run arrival email batching (spec PR4 §5). One email per recipient
// per rung listing ALL guards that fired that rung this run — an email that is
// complete for its run, so a throttled stream never understates an incident.
// Pure: no I/O; the sweep's flush does the sending.

import { formatPhtDateTime } from '@/lib/datetime/pht-datetime'

export type ArrivalBatchKind =
  | 'arrival_soundoff_overdue'
  | 'arrival_soundoff_officer_escalation'
  | 'arrival_soundoff_manager_escalation'
  | 'arrival_soundoff_reminder'

export type ArrivalEmailItem = {
  kind: ArrivalBatchKind
  recipientIds: string[]
  movementId: string
  payload: {
    guard_full_name: string | null
    detachment_name: string | null
    shift: string | null
    effective_date: string
    deadline: string
  }
}

export type ArrivalBatchGroup = { recipientId: string; kind: ArrivalBatchKind; items: ArrivalEmailItem[] }

export function groupArrivalEmails(sink: ArrivalEmailItem[]): ArrivalBatchGroup[] {
  const byKey = new Map<string, ArrivalBatchGroup>()
  for (const it of sink) {
    for (const rid of it.recipientIds) {
      const k = `${rid}::${it.kind}`
      const g = byKey.get(k) ?? { recipientId: rid, kind: it.kind, items: [] }
      g.items.push(it)
      byKey.set(k, g)
    }
  }
  return [...byKey.values()]
}

/** Scan-wide honesty line input: how many OTHER guards are currently overdue
 *  beyond the ones named in this email. Derived from the sweep's own scan
 *  (row.status.state === 'overdue'), so no extra query. */
export function countOthersOverdue(
  scanned: { movementId: string; state: string }[], inEmailMovementIds: string[],
): number {
  const named = new Set(inEmailMovementIds)
  return scanned.filter(r => r.state === 'overdue' && !named.has(r.movementId)).length
}

const KIND_COPY: Record<ArrivalBatchKind, { subject: (n: number) => string; lead: string }> = {
  arrival_soundoff_overdue: {
    subject: n => n === 1 ? 'Guard has not confirmed arrival' : `${n} guards have not confirmed arrival`,
    lead: 'The following newly-deployed guards have not sounded off arrival:',
  },
  arrival_soundoff_officer_escalation: {
    subject: n => n === 1 ? 'ESCALATION: guard still not arrived' : `ESCALATION: ${n} guards still not arrived`,
    lead: 'The following guards are STILL not confirmed arrived (officer escalation):',
  },
  arrival_soundoff_manager_escalation: {
    subject: n => n === 1 ? 'MANAGER ESCALATION: guard still not arrived' : `MANAGER ESCALATION: ${n} guards still not arrived`,
    lead: 'The following guards remain unconfirmed ~24h after their deployment (manager escalation):',
  },
  arrival_soundoff_reminder: {
    subject: () => 'Confirm your arrival',
    lead: 'Please confirm your arrival for the deployment below:',
  },
}

/** Mirror of the canonical HTML-escape in lib/notifications/templates.ts
 *  (not exported there, and that module is server-only + drags
 *  unsubscribe-token deps — importing it would break this module's purity).
 *  Keep the two in sync. */
export function escape(s: string | null | undefined): string {
  if (!s) return ''
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

/** Guard-facing kinds: the recipient is the SUBJECT guard, not an admin.
 *  They must never see org-wide data (others-overdue line) or admin routes. */
const GUARD_FACING_KINDS: ReadonlySet<ArrivalBatchKind> = new Set(['arrival_soundoff_reminder'])

export function buildArrivalBatchEmail(
  kind: ArrivalBatchKind, items: ArrivalEmailItem[], othersOverdue: number,
  inboxUrl: string, appUrl: string,
  /** Pre-built footer HTML (unsubscribe links / prefs line). Built by the
   *  caller — token signing is server-only, this module stays pure. */
  unsubscribeHtml?: string,
): { subject: string; html: string } {
  const copy = KIND_COPY[kind]
  const guardFacing = GUARD_FACING_KINDS.has(kind)
  const rows = items.map(it => {
    const p = it.payload
    const shift = p.shift ? ` (${escape(p.shift)})` : ''
    const deadline = formatPhtDateTime(new Date(p.deadline), 'monthDay')
    return `<tr><td style="padding:4px 8px;border-bottom:1px solid #eee"><strong>${p.guard_full_name ? escape(p.guard_full_name) : 'Unknown guard'}</strong></td>` +
      `<td style="padding:4px 8px;border-bottom:1px solid #eee">${p.detachment_name ? escape(p.detachment_name) : '—'}${shift}</td>` +
      `<td style="padding:4px 8px;border-bottom:1px solid #eee">${escape(p.effective_date)}</td>` +
      `<td style="padding:4px 8px;border-bottom:1px solid #eee">${deadline}</td></tr>`
  }).join('')
  // Org-wide honesty line is for ADMIN rungs only — an individual guard must
  // not learn how many other guards are overdue.
  const othersLine = !guardFacing && othersOverdue > 0
    ? `<p style="color:#b45309">…and ${othersOverdue} other guard${othersOverdue === 1 ? ' is' : 's are'} currently overdue — see the dashboard for the full picture.</p>`
    : ''
  // Links: admin rungs get the admin dashboard; the guard-facing reminder
  // links only to the recipient's own inbox (mirrors the old per-obligation
  // reminder template in lib/notifications/templates.ts, whose CTA was
  // "View in Inbox" → inboxUrl — never an admin route).
  const linksLine = guardFacing
    ? `<p><a href="${inboxUrl}">Your notifications</a></p>`
    : `<p><a href="${appUrl}/dashboard/admin/deployment/arrival-soundoffs">Open the Arrival Sound-Off dashboard</a> · <a href="${inboxUrl}">Your notifications</a></p>`
  const html =
    // Outer container mirrors wrap() in lib/notifications/templates.ts (not
    // exported there) so email clients don't render serif fragments.
    `<div style="font-family:Arial,Helvetica,sans-serif;color:#111827;max-width:520px;">` +
    `<p>${copy.lead}</p>` +
    `<table style="border-collapse:collapse;font-size:14px"><thead><tr>` +
    `<th style="text-align:left;padding:4px 8px">Guard</th><th style="text-align:left;padding:4px 8px">Detachment</th>` +
    `<th style="text-align:left;padding:4px 8px">Date</th><th style="text-align:left;padding:4px 8px">Deadline</th>` +
    `</tr></thead><tbody>${rows}</tbody></table>` +
    othersLine +
    linksLine +
    (unsubscribeHtml ?? '') +
    `</div>`
  return { subject: copy.subject(items.length), html }
}
