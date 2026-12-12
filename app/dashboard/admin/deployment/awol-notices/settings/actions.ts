'use server'

import { requireAdminSectionEdit } from '@/lib/admin-rbac/require'
import { createAdminClient } from '@/lib/supabase/admin'
import { revalidatePath } from 'next/cache'
import { logAuditEvent, AUDIT_ACTIONS } from '@/lib/audit-log'
import { parseDmcGatePolicy, type DmcGatePolicy } from '@/lib/awol/dmc-gate'

type Result = { ok: true } | { ok: false; error: string }

export async function saveAwolSettings(input: {
  deploymentOfficerName: string
  deploymentOfficerTitle: string
  deploymentManagerName: string
  deploymentManagerTitle: string
  hrManagerName: string
  hrManagerTitle: string
  companyTin: string
  postOfficeAddressee: string
  postageRateCents: number
  dmcGatePolicy: DmcGatePolicy
  batchReminderEnabled: boolean
  batchReminderStartDay: number
  returnedAmberDays: number
  returnedRedDays: number
  mailedStaleDays: number
}): Promise<Result> {
  const gate = await requireAdminSectionEdit('deployment', 'edit AWOL notice settings')
  if (!gate.ok) return gate

  if (!Number.isFinite(input.postageRateCents) || input.postageRateCents < 0) {
    return { ok: false, error: 'Invalid postage rate' }
  }

  if (input.dmcGatePolicy !== 'strict' && input.dmcGatePolicy !== 'warn_only') {
    return { ok: false, error: 'Invalid DMC gate policy' }
  }

  if (
    !Number.isInteger(input.batchReminderStartDay) ||
    input.batchReminderStartDay < 1 ||
    input.batchReminderStartDay > 5
  ) {
    return { ok: false, error: 'Invalid reminder start day' }
  }

  for (const v of [input.returnedAmberDays, input.returnedRedDays, input.mailedStaleDays]) {
    if (!Number.isInteger(v) || v < 1 || v > 120) {
      return { ok: false, error: 'Invalid threshold — must be an integer between 1 and 120' }
    }
  }
  if (input.returnedAmberDays >= input.returnedRedDays) {
    return { ok: false, error: 'Amber threshold must be below the red threshold.' }
  }

  const sb: any = createAdminClient()

  // Previous policy value — audited old→new on flip (this key waives a
  // compliance check; "who flipped it and when" must be answerable).
  // A failed read stops the save: the "from" value would otherwise be audited as the strict default.
  const { data: prevRow, error: prevError } = await sb.from('app_settings')
    .select('value').eq('key', 'awol.dmc_gate_policy').maybeSingle()
  if (prevError) {
    console.error('[awol] settings previous policy', { error: prevError })
    return { ok: false, error: 'Couldn\'t check the current settings, so nothing was saved. Try again.' }
  }
  const prevPolicy = parseDmcGatePolicy(prevRow?.value)

  const rows = [
    { key: 'awol.deployment_officer_name',  value: input.deploymentOfficerName },
    { key: 'awol.deployment_officer_title', value: input.deploymentOfficerTitle },
    { key: 'awol.deployment_manager_name',  value: input.deploymentManagerName },
    { key: 'awol.deployment_manager_title', value: input.deploymentManagerTitle },
    { key: 'awol.hr_manager_name',          value: input.hrManagerName },
    { key: 'awol.hr_manager_title',         value: input.hrManagerTitle },
    { key: 'awol.company_tin',              value: input.companyTin },
    { key: 'awol.post_office_addressee',    value: input.postOfficeAddressee },
    { key: 'awol.postage_rate_cents',       value: String(Math.round(input.postageRateCents)) },
    { key: 'awol.dmc_gate_policy',          value: input.dmcGatePolicy },
    { key: 'awol.batch_reminder.enabled',   value: input.batchReminderEnabled ? 'true' : 'false' },
    { key: 'awol.batch_reminder.start_day', value: String(input.batchReminderStartDay) },
    { key: 'awol.returned.amber_days',      value: String(input.returnedAmberDays) },
    { key: 'awol.returned.red_days',        value: String(input.returnedRedDays) },
    { key: 'awol.mailed_stale_days',        value: String(input.mailedStaleDays) },
  ]
  const { error } = await sb.from('app_settings').upsert(
    rows.map(r => ({ ...r, updated_at: new Date().toISOString() })),
    { onConflict: 'key' }
  )
  if (error) return { ok: false, error: error.message }

  // First audit for this form: key names only for ordinary fields, but
  // old→new VALUES for the policy flip specifically (spec Part E.1).
  void logAuditEvent({
    action: AUDIT_ACTIONS.settings.updated,
    resourceType: 'app_settings',
    metadata: {
      section: 'awol-notices',
      keys: rows.map((r: { key: string }) => r.key),
      ...(prevPolicy !== input.dmcGatePolicy
        ? { dmc_gate_policy: { from: prevPolicy, to: input.dmcGatePolicy } }
        : {}),
    },
  }).catch(() => {})

  revalidatePath('/dashboard/admin/deployment/awol-notices')
  revalidatePath('/dashboard/admin/deployment/awol-notices/settings')
  return { ok: true }
}
