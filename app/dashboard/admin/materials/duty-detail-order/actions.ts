'use server'

import { revalidatePath } from 'next/cache'
import { createClient } from '@/lib/supabase/server'
import { requireAdminSectionEdit } from '@/lib/admin-rbac/require'
import { logAuditEvent, AUDIT_ACTIONS } from '@/lib/audit-log'
import { todayPHT } from '@/lib/datetime/pht'
import { loadDdoDashboard } from '@/lib/ddo/dashboard-data'
import { type DdoBulkSummary } from '@/lib/ddo/bulk'
import { resolveOpenRegenRequests } from '@/lib/ddo/regen'
import { emailConfigured, loadDdosToEmail, emailDdos, sendTestDdo } from '@/lib/ddo/email-send'
import { summarizeDdoEmailResults, type DdoEmailSummary } from '@/lib/ddo/email'
import { runDdoBulkGeneration } from '@/lib/ddo/bulk-run'
import { isDdoEmailPaused } from '@/lib/ddo/settings'
import { isValidEmail } from '@/lib/mcdo-stores/validation'
import { runDdoAutomation, type DdoAutomationOutcome } from '@/lib/ddo/automation-run'

const DASHBOARD_PATH = '/dashboard/admin/materials/duty-detail-order'

export type GenerateDdosBulkInput =
  | { mode: 'all_missing' }
  | { mode: 'selected'; detachmentIds: string[] }

export type GenerateDdosBulkResult =
  | { ok: true; data: DdoBulkSummary & { runId: string; scopeLabel: string } }
  | { ok: false; error: string }

export async function generateDdosBulk(input: GenerateDdosBulkInput): Promise<GenerateDdosBulkResult> {
  const gate = await requireAdminSectionEdit('materials', 'bulk-generate duty detail orders')
  if (!gate.ok) return { ok: false, error: gate.error }

  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()
  const actorId = user?.id ?? null

  // One dashboard read gives us active rows (→ all-missing target set) + names.
  const dash = await loadDdoDashboard(supabase)
  const nameById = new Map(dash.rows.map((r) => [r.detachmentId, r.name]))
  const activeIds = new Set(dash.rows.map((r) => r.detachmentId))

  let targetIds: string[]
  let scopeLabel: string
  let runType: string
  if (input.mode === 'all_missing') {
    targetIds = dash.rows.filter((r) => r.status !== 'current').map((r) => r.detachmentId)
    scopeLabel = `All missing (${targetIds.length})`
    runType = 'all_missing'
  } else {
    // Only generate for active detachments (regeneration of a current site is allowed — supersedes).
    targetIds = [...new Set((input.detachmentIds ?? []).filter((id) => activeIds.has(id)))]
    scopeLabel = `Selected (${targetIds.length})`
    runType = 'selected'
  }

  if (targetIds.length === 0) return { ok: false, error: 'No detachments to generate.' }

  const today = todayPHT()
  const { summary, runId } = await runDdoBulkGeneration(supabase, {
    targetIds,
    nameById,
    actorId,
    runType,
    scopeLabel,
    issuedDate: today,
    periodMonth: today.slice(0, 7),
  })

  await logAuditEvent({
    action: AUDIT_ACTIONS.ddo.bulk_generate,
    resourceType: 'ddo_bulk_run',
    resourceId: runId || undefined,
    metadata: {
      run_type: runType,
      generated: summary.generated,
      skipped_empty: summary.skippedEmpty,
      failed: summary.failed.length,
    },
  }).catch(() => {})

  revalidatePath(DASHBOARD_PATH)
  return { ok: true, data: { ...summary, runId, scopeLabel } }
}

/** Admin dismisses the pending regeneration request(s) for a detachment without
 *  generating (e.g. the roster note was already handled). Resolves all open rows. */
export async function dismissDdoRegen(
  detachmentId: string,
): Promise<{ ok: true } | { error: string }> {
  const gate = await requireAdminSectionEdit('materials', 'dismiss a DDO regeneration request')
  if (!gate.ok) return { error: gate.error }
  if (!detachmentId) return { error: 'Missing detachment.' }
  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()
  try {
    await resolveOpenRegenRequests(supabase, detachmentId, user?.id ?? null)
    await logAuditEvent({
      action: AUDIT_ACTIONS.ddo.regen_dismiss,
      resourceType: 'ddo_regen_requests',
      metadata: { detachment_id: detachmentId },
    }).catch(() => {})
    revalidatePath(DASHBOARD_PATH)
    return { ok: true }
  } catch (e) {
    return { error: e instanceof Error ? e.message : 'Failed to dismiss.' }
  }
}

export type EmailDdosResult =
  | { ok: true; data: DdoEmailSummary & { configured: boolean; paused: boolean } }
  | { ok: false; error: string }

/** Email a single DDO (the current DDO for a row) to its detachment email. */
export async function emailDdo(ddoId: string): Promise<EmailDdosResult> {
  const gate = await requireAdminSectionEdit('materials', 'email a duty detail order')
  if (!gate.ok) return { ok: false, error: gate.error }
  if (!ddoId) return { ok: false, error: 'Missing DDO.' }

  const supabase = await createClient()

  if (await isDdoEmailPaused(supabase)) {
    return { ok: true, data: { sent: 0, noRecipient: 0, disabled: 0, pausedCount: 0, pausedByClient: 0, pausedBySite: 0, failed: [], configured: emailConfigured(), paused: true } }
  }

  const { data: { user } } = await supabase.auth.getUser()

  const ddos = await loadDdosToEmail(supabase, { mode: 'single', ddoId })
  if (ddos.length === 0) return { ok: false, error: 'DDO not found or has been voided.' }

  const results = await emailDdos(supabase, ddos, user?.id ?? null)
  revalidatePath(DASHBOARD_PATH)
  return { ok: true, data: { ...summarizeDdoEmailResults(results), configured: emailConfigured(), paused: false } }
}

export type EmailDdosBulkInput =
  | { mode: 'all_current' }
  | { mode: 'selected'; detachmentIds: string[] }

/** Email every current DDO (all active sites, or a selected subset) to each
 *  detachment's email. No-address sites are skipped and reported. */
export async function emailDdosBulk(input: EmailDdosBulkInput): Promise<EmailDdosResult> {
  const gate = await requireAdminSectionEdit('materials', 'bulk-email duty detail orders')
  if (!gate.ok) return { ok: false, error: gate.error }

  const supabase = await createClient()

  if (await isDdoEmailPaused(supabase)) {
    return { ok: true, data: { sent: 0, noRecipient: 0, disabled: 0, pausedCount: 0, pausedByClient: 0, pausedBySite: 0, failed: [], configured: emailConfigured(), paused: true } }
  }

  const { data: { user } } = await supabase.auth.getUser()

  const ddos = await loadDdosToEmail(supabase, input)
  if (ddos.length === 0) return { ok: false, error: 'No current DDOs to email.' }

  const results = await emailDdos(supabase, ddos, user?.id ?? null)
  revalidatePath(DASHBOARD_PATH)
  return { ok: true, data: { ...summarizeDdoEmailResults(results), configured: emailConfigured(), paused: false } }
}

/** Dry-run the daily automation (no writes/sends/stamps) for the dashboard card. */
export async function previewDdoAutomation(): Promise<
  { ok: true; data: DdoAutomationOutcome } | { ok: false; error: string }
> {
  const gate = await requireAdminSectionEdit('materials', 'preview the DDO automation run')
  if (!gate.ok) return { ok: false, error: gate.error }
  const supabase = await createClient()
  const outcome = await runDdoAutomation(supabase, { today: todayPHT(), dryRun: true })
  return { ok: true, data: outcome }
}

/** Send a TEST DDO email to an arbitrary address (bypasses every pause; no stamp). */
export async function sendTestDdoEmail(
  toAddress: string,
): Promise<{ ok: true; status: 'sent' | 'disabled' } | { ok: false; error: string }> {
  const gate = await requireAdminSectionEdit('materials', 'send a test DDO email')
  if (!gate.ok) return { ok: false, error: gate.error }
  const addr = (toAddress ?? '').trim()
  if (!isValidEmail(addr)) return { ok: false, error: 'Enter a valid email address.' }

  const supabase = await createClient()
  const res = await sendTestDdo(supabase, addr)
  await logAuditEvent({
    action: AUDIT_ACTIONS.ddo.email_test,
    resourceType: 'detachment_ddo',
    metadata: { to: addr, status: res.status },
  }).catch(() => {})

  if (res.status === 'failed') return { ok: false, error: res.error ?? 'Test email failed to send.' }
  return { ok: true, status: res.status }
}

/** Set a detachment's DDO-email pause state (inherit/pause/send) from the command center. */
export async function setDetachmentDdoEmailPause(
  detachmentId: string,
  state: 'inherit' | 'pause' | 'send',
): Promise<{ ok: true } | { ok: false; error: string }> {
  const gate = await requireAdminSectionEdit('materials', 'change a detachment\'s DDO email pause state')
  if (!gate.ok) return { ok: false, error: gate.error }
  if (!detachmentId) return { ok: false, error: 'Missing detachment.' }
  const value = state === 'pause' ? true : state === 'send' ? false : null

  const supabase = await createClient()
  const { error } = await (supabase as any)
    .from('detachments').update({ ddo_email_paused: value }).eq('id', detachmentId)
  if (error) return { ok: false, error: error.message }

  await logAuditEvent({
    action: AUDIT_ACTIONS.ddo.email_pause_set,
    resourceType: 'detachment',
    resourceId: detachmentId,
    metadata: { state },
  }).catch(() => {})
  revalidatePath(DASHBOARD_PATH)
  return { ok: true }
}
