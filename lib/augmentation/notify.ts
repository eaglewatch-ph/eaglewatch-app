// lib/augmentation/notify.ts
//
// Notification wrappers for the augmentation-report workflow, modeled 1:1 on
// lib/idof/accounting-notify.ts:
//   1. augmentation_filed             (admin)    — supervisor files a report.
//   2. augmentation_reviewed          (personal) — filer is told approved/rejected.
//   3. augmentation_closeout_summary  (admin)    — accounting told at closeout.
// All three notification_registry rows already exist (migration
// 20260717170200_augmentation_notification_registry.sql).
import 'server-only'
import type { SupabaseClient } from '@supabase/supabase-js'
import { getNotificationMeta } from '@/lib/notifications/registry'
import { notifyAdmins } from '@/lib/notifications/admin-notify'
import { todayPHT, formatDatePHT } from '@/lib/datetime/pht'

/** Tenant / JRF (20260925100000) tail shared by every admin notice that
 *  carries them — appended when present, omitted cleanly when both are
 *  blank/absent (decision 1: not every detachment uses JRFs — this must
 *  NEVER render as "missing"). Single source so the filed notice and the
 *  closeout summary render it identically. */
function tenantJrfTail(tenantName?: string | null, jrfSignedOn?: string | null): string {
  return [
    tenantName ? `Tenant: ${tenantName}.` : null,
    jrfSignedOn ? `JRF signed ${formatDatePHT(jrfSignedOn)}.` : null,
  ].filter(Boolean).join(' ')
}

export type AugmentationFiledArgs = {
  reportId: string
  detachmentId: string
  detachmentName: string
  guardName: string
  /** Tenant / JRF (20260925100000) — both optional, set at filing time (the
   *  filer may enter both). Appended to the notice when present, omitted
   *  cleanly when absent — never flagged as missing (decision 1). */
  tenantName?: string | null
  jrfSignedOn?: string | null
}

/** Notify admins (Deployment class + owner audience per the registry) that a
 *  supervisor filed an augmentation report awaiting approval. Throws on a
 *  hard failure — callers that are fire-and-forget must wrap in try/catch
 *  (see notifyFiledAfterWrite below). */
export async function sendAugmentationFiledNotice(args: AugmentationFiledArgs): Promise<void> {
  const meta = await getNotificationMeta('admin', 'augmentation_filed')
  if (!meta.enabled) return // kill switch — no send

  const tail = tenantJrfTail(args.tenantName, args.jrfSignedOn)

  await notifyAdmins({
    allFailed: 'queue',
    type: 'augmentation_filed',
    priority: 'medium',
    detachmentId: args.detachmentId,
    resourceType: 'augmentation_report',
    resourceId: args.reportId,
    title: `Augmentation filed — ${args.detachmentName}`,
    body: `${args.guardName} — awaiting approval at ${args.detachmentName}.${tail ? ` ${tail}` : ''}`,
  })
}

export type AugmentationReviewedArgs = {
  reportId: string
  filerUserId: string
  approved: boolean
  reason?: string | null
}

/** Notify the filing supervisor that their augmentation report was approved
 *  or rejected. Inserts directly into the personal `notifications` table
 *  (recipient_id/kind/payload — matches the shape used by
 *  lib/movements/awol-notify.ts and lib/discipline/nudge-core.ts). */
export async function sendAugmentationReviewedNotice(
  supabase: SupabaseClient, args: AugmentationReviewedArgs,
): Promise<void> {
  const meta = await getNotificationMeta('personal', 'augmentation_reviewed')
  if (!meta.enabled) return // kill switch — no send

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { error } = await (supabase as any).from('notifications').insert({
    recipient_id: args.filerUserId,
    kind: 'augmentation_reviewed',
    payload: { approved: args.approved, reason: args.reason ?? null, report_id: args.reportId },
  })
  if (error) throw error
}

export type AugmentationCloseoutArgs = {
  idofId: string
  reportId: string
  detachmentId: string
  detachmentName: string
  matchedDays: number
  plannedDays: number
  /** Tenant / JRF (20260925100000) — both optional. Appended to the notice
   *  when present, omitted cleanly when absent — never flagged as missing
   *  (decision 1: not every detachment uses JRFs). */
  tenantName?: string | null
  jrfSignedOn?: string | null
}

/** Notify accounting-class admins that a temporary augmentation was verified
 *  at closeout, and (first-stamp-wins) stamp accounting_informed_at on the
 *  linked idof_entries row — mirrors sendIdofAccountingNotice's auto-stamp. */
export async function sendAugmentationCloseoutSummary(
  supabase: SupabaseClient, args: AugmentationCloseoutArgs,
): Promise<void> {
  const meta = await getNotificationMeta('admin', 'augmentation_closeout_summary')
  if (!meta.enabled) return // kill switch — no send, no stamp

  const tail = tenantJrfTail(args.tenantName, args.jrfSignedOn)

  await notifyAdmins({
    allFailed: 'queue',
    type: 'augmentation_closeout_summary',
    priority: 'medium',
    detachmentId: args.detachmentId,
    resourceType: 'idof_entry',
    resourceId: args.idofId,
    title: `Augmentation completed — ${args.detachmentName}`,
    body: `Verified ${args.matchedDays}/${args.plannedDays} planned days. Please update billing.${tail ? ` ${tail}` : ''}`,
  })

  // Auto-stamp accounting_informed_at only if still empty (atomic-ish via .is filter).
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  await (supabase as any)
    .from('idof_entries')
    .update({ accounting_informed_at: todayPHT() } as never)
    .eq('id', args.idofId)
    .is('accounting_informed_at', null)
}

/** Fire-and-forget wrapper for the file-report write path — never throws,
 *  never blocks the write. */
export const notifyFiledAfterWrite = (
  args: Parameters<typeof sendAugmentationFiledNotice>[0],
): Promise<void> =>
  sendAugmentationFiledNotice(args).catch((e) => console.error('[augmentation filed notify]', e))

/** Fire-and-forget wrapper for the approve/reject write path — never throws,
 *  never blocks the write. */
export const notifyReviewedAfterWrite = (
  supabase: SupabaseClient,
  args: Parameters<typeof sendAugmentationReviewedNotice>[1],
): Promise<void> =>
  sendAugmentationReviewedNotice(supabase, args).catch((e) => console.error('[augmentation reviewed notify]', e))

/** Fire-and-forget wrapper for the closeout/complete write path — never
 *  throws, never blocks the write. */
export const notifyCloseoutAfterWrite = (
  supabase: SupabaseClient,
  args: Parameters<typeof sendAugmentationCloseoutSummary>[1],
): Promise<void> =>
  sendAugmentationCloseoutSummary(supabase, args).catch((e) => console.error('[augmentation closeout notify]', e))
