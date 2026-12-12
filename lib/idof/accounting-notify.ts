import 'server-only'
import type { SupabaseClient } from '@supabase/supabase-js'
import { toCountGrid, type IdofEntryLike } from './history-row'
import { getNotificationMeta } from '@/lib/notifications/registry'
import { notifyAdmins } from '@/lib/notifications/admin-notify'
import { escapeHtml } from '@/lib/notifications/admin-email-body'
import { sendEmail } from '@/lib/notifications/email'
import { getIdofAccountingExtraEmails } from './accounting-settings'
import { getRequestTodayPHT } from '@/lib/datetime/request-now'

const KIND = 'idof.accounting_notice'
const APP_URL = process.env.NEXT_PUBLIC_APP_URL ?? 'https://ewiapp.eaglewatch.ph'

/** Pure: did the count grid or hours-per-day change between two IDOF rows? */
export function idofCountsChanged(before: IdofEntryLike, after: IdofEntryLike): boolean {
  if (Number(before.hours_per_day ?? 0) !== Number(after.hours_per_day ?? 0)) return true
  const b = toCountGrid(before), a = toCountGrid(after)
  for (let i = 0; i < 7; i++) {
    if (b.ds[i] !== a.ds[i] || b.ns[i] !== a.ns[i]) return true
  }
  return false
}

export type AccountingNoticeArgs = {
  idofId: string
  detachmentId: string
  detachmentName: string
  op: 'create' | 'update'
}

/** Send the accounting notice (in-app + email via registry) and, if the kind is
 *  enabled, stamp accounting_informed_at (only when currently null). Throws on a
 *  hard DB failure — callers that are fire-and-forget must wrap in try/catch. */
export async function sendIdofAccountingNotice(
  supabase: SupabaseClient, args: AccountingNoticeArgs,
): Promise<void> {
  const meta = await getNotificationMeta('admin', KIND)
  if (!meta.enabled) return // kill switch — no send, no stamp

  const verb = args.op === 'create' ? 'filed' : 'updated'
  const title = `IDOF ${verb} — ${args.detachmentName}`
  const body = `An authorized-manhour (IDOF) entry was ${verb} for ${args.detachmentName}. Please update accounting records.`

  await notifyAdmins({
    allFailed: 'queue',
    type: KIND,
    priority: 'medium',
    detachmentId: args.detachmentId,
    resourceType: 'idof_entry',
    resourceId: args.idofId,
    title,
    body,
  })

  // Fan the email copy to any non-app accounting addresses (best-effort).
  if (meta.channels.includes('email')) {
    const extra = await getIdofAccountingExtraEmails(supabase)
    // title/body embed args.detachmentName (admin-editable) → escape before
    // interpolating into raw HTML, matching the notifyAdmins email path.
    const safeBody = escapeHtml(body)
    for (const to of extra) {
      await sendEmail({
        to,
        subject: title,
        html: `<p>${safeBody}</p><p><a href="${APP_URL}/dashboard/admin/clients/idof">Open the IDOF Command Center</a></p>`,
        log: { source: 'admin', kind: KIND, resourceType: 'idof_entry', resourceId: args.idofId },
        throttle: { source: 'admin', kind: KIND },
      }).catch(() => {})
    }
  }

  // Auto-stamp accounting_informed_at only if still empty (atomic-ish via .is filter).
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  await (supabase as any)
    .from('idof_entries')
    .update({ accounting_informed_at: getRequestTodayPHT() } as never)
    .eq('id', args.idofId)
    .is('accounting_informed_at', null)
}

/** Fire-and-forget wrapper for the createIdof / updateIdof write paths — never
 *  throws, never blocks the IDOF write. */
export async function notifyAccountingAfterIdofWrite(
  supabase: SupabaseClient, args: AccountingNoticeArgs,
): Promise<void> {
  try {
    await sendIdofAccountingNotice(supabase, args)
  } catch (e) {
    console.error('[notifyAccountingAfterIdofWrite] failed:', e)
  }
}
