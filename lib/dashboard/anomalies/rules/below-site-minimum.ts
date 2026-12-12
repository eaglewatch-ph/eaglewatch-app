// lib/dashboard/anomalies/rules/below-site-minimum.ts
// Guards posted at a detachment with a min_years_experience whose total experience
// (include outside) is below it. Empty until an owner sets a site minimum.
import type { AnomalyRule, AnomalyResult, AnomalyItem, AnomalyCtx } from '../types'
import { guardsBelowMinimum } from '@/lib/experience/minimums'
import type { GuardFact } from '@/lib/experience/types'
import { EMPLOYEE_ON_DUTY_COUNTED_STATUSES } from '@/lib/employee-statuses'
import { selectAllInChunks } from '@/lib/supabase/chunked-in'

const KEY = 'below-site-minimum'
const LABEL = 'Below site minimum experience'
const DRILL = '/dashboard/admin/anomalies/below-site-minimum'
const CLASSIFICATION = 'deployment' as const
const POSTED = new Set<string>(EMPLOYEE_ON_DUTY_COUNTED_STATUSES)

const EMPTY_OK: AnomalyResult = {
  key: KEY, label: LABEL, classification: CLASSIFICATION,
  count: 0, severity: 'ok', items: [], drillHref: DRILL,
}
const UNAVAILABLE: AnomalyResult = { ...EMPTY_OK, unavailable: true }

export const belowSiteMinimumRule: AnomalyRule = {
  key: KEY,
  label: LABEL,
  classification: CLASSIFICATION,

  async compute(ctx: AnomalyCtx): Promise<AnomalyResult> {
    const { supabase } = ctx

    const { data: detData, error: detErr } = await (supabase as any)
      .from('detachments')
      .select('id, name, min_years_experience')
      .not('min_years_experience', 'is', null)
    if (detErr) return UNAVAILABLE
    const dets = (detData ?? []) as { id: string; name: string; min_years_experience: number }[]
    if (dets.length === 0) return EMPTY_OK
    const minByDet = new Map(dets.map((d) => [d.id, d.min_years_experience]))
    const detNameById = new Map(dets.map((d) => [d.id, d.name]))

    // Read only the guards guardsBelowMinimum can keep (posted status, at a detachment with a minimum)
    // and hand THEIR ids to the id-scoped facts RPC, instead of pulling every guard's facts (~2.7 MB).
    // get_guard_experience_facts() is exactly get_guard_experience_facts_for(NULL): same body, so the
    // per-guard facts are identical. The employees read is invoker-RLS like the RPC, so the id set is
    // never wider than what the whole-company call could see. full_name rides along for the labels.
    let posted: { id: string; full_name: string }[]
    try {
      posted = await selectAllInChunks<{ id: string; full_name: string }>(
        [...minByDet.keys()],
        (chunk) =>
          (supabase as any)
            .from('employees')
            .select('id, full_name')
            .eq('employee_type', 'guard')
            .in('status', [...POSTED])
            .in('detachment_id', chunk),
      )
    } catch {
      return UNAVAILABLE
    }
    if (posted.length === 0) return EMPTY_OK
    const nameById = new Map(posted.map((r) => [r.id, r.full_name]))

    const { data: factsData, error: factsErr } = await (supabase as any).rpc('get_guard_experience_facts_for', {
      p_employee_ids: [...nameById.keys()],
    })
    if (factsErr) return UNAVAILABLE
    const facts = (factsData ?? []) as GuardFact[]

    const rows = guardsBelowMinimum(facts, minByDet, 'all', POSTED)
    if (rows.length === 0) return EMPTY_OK

    const items: AnomalyItem[] = rows.map((r) => ({
      id: r.id,
      name: nameById.get(r.id) ?? 'Unknown',
      subText: `${detNameById.get(r.detachmentId) ?? '—'} · ${r.totalYears.toFixed(1)} yrs · site min ${r.minYears}`,
      href: `/dashboard/admin/human-resources/employees/${r.id}`,
      mapHref: `/dashboard/admin/clients/detachments?view=map&lens=workforce&focus=${r.detachmentId}`,
      severity: 'warn',
    }))

    return {
      key: KEY, label: LABEL, classification: CLASSIFICATION,
      count: items.length,
      severity: 'warn',
      items,
      drillHref: DRILL,
    }
  },
}
