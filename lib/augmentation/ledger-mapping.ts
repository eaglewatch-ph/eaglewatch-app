// lib/augmentation/ledger-mapping.ts
export type AugmentationForLedger = {
  id: string
  detachment_id: string
  submitted_by: string
  report_date: string
  end_date: string
  shift: 'day' | 'night'
  hours: number | null
  guards_count: number
  report_kind: 'augmentation' | 'temporary_reduction'
  augmenting_guard_name?: string | null
  reason: string
  /** Tenant (20260925100000) — mirrors approve_augmentation_report's own
   *  fallback: trimmed tenant name, or 'General' when blank. */
  tenant_name?: string | null
}

const DOW_DS = ['mon_ds_count','tue_ds_count','wed_ds_count','thu_ds_count','fri_ds_count','sat_ds_count','sun_ds_count'] as const
const DOW_NS = ['mon_ns_count','tue_ns_count','wed_ns_count','thu_ns_count','fri_ns_count','sat_ns_count','sun_ns_count'] as const
const DOW_LEGACY = ['mon_count','tue_count','wed_count','thu_count','fri_count','sat_count','sun_count'] as const

/** Map an augmentation report to the exact idof_entries insert payload.
 *  Mirrors the SQL in approve_augmentation_report() — keep the two in lockstep. */
export function reportToIdofRow(r: AugmentationForLedger): Record<string, unknown> {
  const n = r.guards_count
  const isDay = r.shift === 'day'
  const counts: Record<string, number> = {}
  for (const k of DOW_DS) counts[k] = isDay ? n : 0
  for (const k of DOW_NS) counts[k] = isDay ? 0 : n
  for (const k of DOW_LEGACY) counts[k] = n // legacy mirror = active side
  const remarks = `Augmentation report — ${r.augmenting_guard_name ?? 'guard'}: ${r.reason.slice(0, 180)}`
  return {
    detachment_id: r.detachment_id,
    post_assignment: r.tenant_name?.trim() || 'General',
    post_type: 'temporary',
    request_type: r.report_kind === 'temporary_reduction' ? 'decrease' : 'increase',
    shift: r.shift,
    start_date: r.report_date,
    end_date: r.end_date,
    hours_per_day: r.hours ?? 12,
    ...counts,
    remarks,
    created_by: r.submitted_by, // profiles.id == auth.users.id in this app
    augmentation_report_id: r.id,
    import_source: null,
  }
}
