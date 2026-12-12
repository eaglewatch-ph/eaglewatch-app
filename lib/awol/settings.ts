import 'server-only'
import { createAdminClient } from '@/lib/supabase/admin'
import { parseDmcGatePolicy, type DmcGatePolicy } from './dmc-gate'
import { parseBatchReminderEnabled, parseBatchReminderStartDay } from './batch-reminder'

export type AwolSettings = {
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
}

const KEY_MAP: Record<keyof AwolSettings, string> = {
  deploymentOfficerName:  'awol.deployment_officer_name',
  deploymentOfficerTitle: 'awol.deployment_officer_title',
  deploymentManagerName:  'awol.deployment_manager_name',
  deploymentManagerTitle: 'awol.deployment_manager_title',
  hrManagerName:          'awol.hr_manager_name',
  hrManagerTitle:         'awol.hr_manager_title',
  companyTin:             'awol.company_tin',
  postOfficeAddressee:    'awol.post_office_addressee',
  postageRateCents:       'awol.postage_rate_cents',
  dmcGatePolicy:          'awol.dmc_gate_policy',
  batchReminderEnabled:   'awol.batch_reminder.enabled',
  batchReminderStartDay:  'awol.batch_reminder.start_day',
  returnedAmberDays:      'awol.returned.amber_days',
  returnedRedDays:        'awol.returned.red_days',
  mailedStaleDays:        'awol.mailed_stale_days',
}

/** Integer day threshold, clamped to sane bounds; falls back on garbage. */
export function parseThresholdDays(raw: string | null | undefined, fallback: number): number {
  const v = parseInt(String(raw ?? ''), 10)
  if (!Number.isFinite(v) || v < 1 || v > 120) return fallback
  return v
}

/** Reads the AWOL settings. THROWS when the read fails: a missing row falls back to its default, but a failed read must not,
 *  or letters print blank signatory names, the DMC gate silently turns strict and the Settings form can be saved over the real values. */
export async function getAwolSettings(): Promise<AwolSettings> {
  const sb: any = createAdminClient()
  const keys = Object.values(KEY_MAP)
  const { data, error } = await sb.from('app_settings').select('key,value').in('key', keys)
  if (error) throw new Error('AWOL settings read failed')
  const m = new Map<string, string>((data ?? []).map((r: any) => [r.key, r.value]))
  return {
    deploymentOfficerName:  m.get(KEY_MAP.deploymentOfficerName)  ?? '',
    deploymentOfficerTitle: m.get(KEY_MAP.deploymentOfficerTitle) ?? 'Deployment Officer',
    deploymentManagerName:  m.get(KEY_MAP.deploymentManagerName)  ?? '',
    deploymentManagerTitle: m.get(KEY_MAP.deploymentManagerTitle) ?? 'Deployment Manager',
    hrManagerName:          m.get(KEY_MAP.hrManagerName)          ?? '',
    hrManagerTitle:         m.get(KEY_MAP.hrManagerTitle)         ?? 'HR Manager',
    companyTin:             m.get(KEY_MAP.companyTin)             ?? '',
    postOfficeAddressee:    m.get(KEY_MAP.postOfficeAddressee)    ?? 'VETERANS OFFICE, Quezon City, Philippines',
    postageRateCents:       parseInt(m.get(KEY_MAP.postageRateCents) || '7700', 10),
    dmcGatePolicy:          parseDmcGatePolicy(m.get(KEY_MAP.dmcGatePolicy)),
    batchReminderEnabled:   parseBatchReminderEnabled(m.get(KEY_MAP.batchReminderEnabled)),
    batchReminderStartDay:  parseBatchReminderStartDay(m.get(KEY_MAP.batchReminderStartDay)),
    returnedAmberDays:      parseThresholdDays(m.get(KEY_MAP.returnedAmberDays), 7),
    returnedRedDays:        parseThresholdDays(m.get(KEY_MAP.returnedRedDays), 14),
    mailedStaleDays:        parseThresholdDays(m.get(KEY_MAP.mailedStaleDays), 30),
  }
}
