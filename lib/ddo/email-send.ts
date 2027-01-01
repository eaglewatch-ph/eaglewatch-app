// lib/ddo/email-send.ts
//
// Server-only orchestration for emailing a DDO PDF (PR D). Loads the target
// DDO(s), renders the PR-C PDF to a Buffer, sends via the existing Resend infra
// (sendEmail), then stamps detachment_ddos.last_emailed_* and writes an audit
// row. Pure helpers (recipient resolution, summarizer) live in lib/ddo/email.ts.

import 'server-only'
import type { SupabaseClient } from '@supabase/supabase-js'
import { createAdminClient } from '@/lib/supabase/admin'
import { sendEmail } from '@/lib/notifications/email'
import { logAuditEvent, AUDIT_ACTIONS } from '@/lib/audit-log'
import { selectInChunks } from '@/lib/supabase/chunked-in'
import { userFacingDbError } from '@/lib/supabase/user-facing-error'
import { todayPHT, formatDatePHT } from '@/lib/datetime/pht'
import { loadDdoRecsByIds } from '@/lib/ddo/pdf/load'
import { recsToDdoPrintGroups, type DdoPrintGroup, type DdoSignatoryVisibility } from '@/lib/ddo/print-groups'
import { getDdoSignatoryVisibility } from '@/lib/ddo/settings'
import { renderDdoPdf } from '@/lib/ddo/pdf/render'
import { ddoPdfFilename } from '@/lib/ddo/pdf/query'
import { loadDdoDashboard } from '@/lib/ddo/dashboard-data'
import {
  resolveDdoEmailRecipients,
  buildDdoEmailContent,
  resolveDdoEmailPause,
  type DdoEmailResult,
} from '@/lib/ddo/email'
import { buildSampleDdoPrintGroup } from '@/lib/ddo/sample'
import { buildDdoSnapshot } from '@/lib/ddo/snapshot'
import { DDO_SETTING_KEYS } from '@/lib/ddo/constants'

/** True when the email subsystem is actually configured (flag + key). When
 *  false, sends are reported as 'disabled' (a dry-run) without marking failures. */
export function emailConfigured(): boolean {
  return process.env.EMAIL_NOTIFICATIONS_ENABLED === 'true' && !!process.env.RESEND_API_KEY
}

export type DdoToEmail = {
  ddoId: string
  detachmentId: string
  detachmentName: string
  periodLabel: string
  ddoNo: string
  email: string | null
  detachmentPaused: boolean | null
  clientPaused: boolean | null
}

export type EmailScope =
  | { mode: 'single'; ddoId: string }
  | { mode: 'all_current' }
  | { mode: 'selected'; detachmentIds: string[] }

type DdoEmailRec = {
  id: string
  detachment_id: string
  ddo_no: string
  period_label: string
  voided_at: string | null
  detachments: {
    name: string | null
    email: string | null
    ddo_email_paused: boolean | null
    clients: { ddo_email_paused: boolean | null } | null
  } | null
}

/** Resolve the scope into a list of non-voided DDOs to email (with detachment
 *  name + email). For all_current/selected, targets each active detachment's
 *  CURRENT DDO (the one covering today). */
export async function loadDdosToEmail(supabase: SupabaseClient, scope: EmailScope): Promise<DdoToEmail[]> {
  let ddoIds: string[]
  if (scope.mode === 'single') {
    ddoIds = [scope.ddoId]
  } else {
    const dash = await loadDdoDashboard(supabase)
    let rows = dash.rows.filter((r) => r.currentDdoId)
    if (scope.mode === 'selected') {
      const set = new Set(scope.detachmentIds)
      rows = rows.filter((r) => set.has(r.detachmentId))
    }
    ddoIds = rows.map((r) => r.currentDdoId as string)
  }
  if (ddoIds.length === 0) return []

  // detachment_ddos has a single FK to detachments → bare embed is safe.
  const recs = await selectInChunks<DdoEmailRec>(ddoIds, (chunk) =>
    // The site address is read by the server; every caller is a gated Materials action or the cron.
    (createAdminClient() as any)
      .from('detachment_ddos')
      .select('id, detachment_id, ddo_no, period_label, voided_at, detachments(name, email, ddo_email_paused, clients(ddo_email_paused))')
      .in('id', chunk),
  )
  return recs
    .filter((r) => !r.voided_at) // never email a voided DDO
    .map((r) => ({
      ddoId: r.id,
      detachmentId: r.detachment_id,
      detachmentName: r.detachments?.name ?? '',
      periodLabel: r.period_label,
      ddoNo: r.ddo_no,
      email: r.detachments?.email ?? null,
      detachmentPaused: r.detachments?.ddo_email_paused ?? null,
      clientPaused: r.detachments?.clients?.ddo_email_paused ?? null,
    }))
}

/** Email one DDO. Order: pause check → resolve recipients → (disabled? dry-run)
 *  → render PDF → send → stamp + audit. Stamps last_emailed_* only on a real
 *  send attempt. Paused DDOs exit before recipient resolution/render/send/stamp. */
export async function emailOneDdo(
  supabase: SupabaseClient,
  ddo: DdoToEmail,
  actorId: string | null,
  globalPaused = false,
  visibility?: DdoSignatoryVisibility,
): Promise<DdoEmailResult> {
  const base = { detachmentId: ddo.detachmentId, ddoId: ddo.ddoId }

  // Per-DDO pause (global > site > client). Paused → no render/send/stamp.
  const pause = resolveDdoEmailPause({
    globalPaused,
    clientPaused: ddo.clientPaused,
    detachmentPaused: ddo.detachmentPaused,
  })
  if (pause.paused) return { ...base, status: 'paused', reason: pause.reason as 'global' | 'client' | 'detachment' }

  const recipients = resolveDdoEmailRecipients({ email: ddo.email })
  if (recipients.length === 0) return { ...base, status: 'no_recipient' }

  // Dry-run when the email subsystem is off (local/preview): report what WOULD
  // send without rendering/sending or marking a bounce.
  if (!emailConfigured()) return { ...base, status: 'disabled', to: recipients }

  // Render the PR-C PDF to a Buffer.
  let pdfBase64: string
  try {
    const recs = await loadDdoRecsByIds(supabase, [ddo.ddoId])
    const vis = visibility ?? await getDdoSignatoryVisibility(supabase)
    const groups = recsToDdoPrintGroups(recs, [ddo.ddoId], vis)
    const buffer = await renderDdoPdf(groups)
    pdfBase64 = buffer.toString('base64')
  } catch (e) {
    // The result reaches the send dialog and the batch summary; the raw text stays in the server log.
    console.error('[ddo-email] pdf render failed', { detachmentId: ddo.detachmentId, error: e })
    return { ...base, status: 'failed', error: userFacingDbError(e instanceof Error ? e : null, 'Could not render the PDF. Please try again.') }
  }

  const { subject, html } = buildDdoEmailContent({
    detachmentName: ddo.detachmentName,
    periodLabel: ddo.periodLabel,
    ddoNo: ddo.ddoNo,
  })
  const filename = ddoPdfFilename({ kind: 'single', ddoNo: ddo.ddoNo, today: todayPHT() })

  const result = await sendEmail({
    to: recipients[0],
    subject,
    html,
    attachments: [{ filename, content: pdfBase64 }],
    log: { source: 'ddo', kind: 'ddo.delivery', resourceType: 'detachment_ddo', resourceId: ddo.ddoId },
  })

  const status: 'sent' | 'failed' = result.ok ? 'sent' : 'failed'
  await (supabase as any)
    .from('detachment_ddos')
    .update({ last_emailed_at: new Date().toISOString(), last_emailed_to: recipients, last_email_status: status })
    .eq('id', ddo.ddoId)

  await logAuditEvent({
    action: AUDIT_ACTIONS.ddo.email,
    resourceType: 'detachment_ddo',
    resourceId: ddo.ddoId,
    metadata: {
      detachment_id: ddo.detachmentId,
      to: recipients,
      status,
      ...(result.ok ? {} : { error: result.error }),
    },
  }).catch(() => {})

  return result.ok
    ? { ...base, status: 'sent', to: recipients }
    : { ...base, status: 'failed', error: result.error }
}

/** Sequentially email a list of DDOs (sequential keeps PDF render memory bounded
 *  and avoids Resend rate spikes). */
export async function emailDdos(
  supabase: SupabaseClient,
  ddos: DdoToEmail[],
  actorId: string | null,
  globalPaused = false,
): Promise<DdoEmailResult[]> {
  // Read the signatory-visibility toggles once for the whole batch (avoids a
  // per-DDO settings round-trip).
  const visibility = await getDdoSignatoryVisibility(supabase)
  const out: DdoEmailResult[] = []
  for (const ddo of ddos) out.push(await emailOneDdo(supabase, ddo, actorId, globalPaused, visibility))
  return out
}

/** Send a TEST DDO email to an arbitrary address. Bypasses ALL pause switches
 *  and does NOT stamp last_emailed_*. Uses the most-recent CURRENT DDO (real
 *  frozen snapshot) or a synthetic sample if none exists. */
export async function sendTestDdo(
  supabase: SupabaseClient,
  toAddress: string,
): Promise<{ status: 'sent' | 'failed' | 'disabled'; error?: string }> {
  // Dry-run when the email subsystem is off (local/preview) — before any DB I/O.
  if (!emailConfigured()) return { status: 'disabled' }

  // 1. Resolve a print group: prefer a real current DDO (frozen signatories).
  //    The signatory-visibility toggles apply at render time so the test PDF
  //    mirrors what a live DDO would print.
  const visibility = await getDdoSignatoryVisibility(supabase)
  const dash = await loadDdoDashboard(supabase)
  const firstCurrent = dash.rows.find((r) => r.currentDdoId)
  let groups: DdoPrintGroup[]
  let placeName = 'Sample Detachment'
  let ddoNo = 'TEST-SAMPLE'
  if (firstCurrent?.currentDdoId) {
    const recs = await loadDdoRecsByIds(supabase, [firstCurrent.currentDdoId])
    groups = recsToDdoPrintGroups(recs, [firstCurrent.currentDdoId], visibility)
    placeName = firstCurrent.name
    ddoNo = firstCurrent.currentDdoNo ?? 'TEST'
  } else {
    const { data } = await (supabase as any)
      .from('app_settings').select('key, value').in('key', DDO_SETTING_KEYS as unknown as string[])
    const settingsMap: Record<string, string> =
      Object.fromEntries(((data ?? []) as { key: string; value: string }[]).map((r) => [r.key, r.value]))
    const snapshot = buildDdoSnapshot([], new Map(), settingsMap)
    groups = [buildSampleDdoPrintGroup({ snapshot, dateLong: formatDatePHT(todayPHT()), visibility })]
  }

  let pdfBase64: string
  try {
    const buffer = await renderDdoPdf(groups)
    pdfBase64 = buffer.toString('base64')
  } catch (e) {
    console.error('[ddo-email] test pdf render failed', { error: e })
    return { status: 'failed', error: userFacingDbError(e instanceof Error ? e : null, 'Could not render the PDF. Please try again.') }
  }

  const { subject, html } = buildDdoEmailContent({ detachmentName: placeName, periodLabel: 'Delivery test', ddoNo })
  const result = await sendEmail({
    to: toAddress,
    subject: `[TEST] ${subject}`,
    html: `<p style="font-family:Arial,sans-serif;font-size:13px;color:#b45309"><strong>This is a delivery test</strong> — not a live DDO notice.</p>${html}`,
    attachments: [{ filename: 'TEST-DDO.pdf', content: pdfBase64 }],
    log: { source: 'ddo', kind: 'ddo.delivery_test', resourceType: 'detachment_ddo', resourceId: firstCurrent?.currentDdoId ?? undefined },
  })
  return result.ok ? { status: 'sent' } : { status: 'failed', error: result.error }
}
