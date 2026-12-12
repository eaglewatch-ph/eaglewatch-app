import type { AnomalyRule, AnomalyResult, AnomalyItem } from '../types'
import { RENEWAL_AGING_THRESHOLD_DAYS } from '@/lib/doc201/renewal'
import { diffDaysPHT, phtDateOf } from '@/lib/datetime/pht'

const KEY = 'doc201-renewal-aging'
const LABEL = '201 renewals stuck in review'
const DRILL = '/dashboard/admin/anomalies/doc201-renewal-aging'
const CLASSIFICATION = 'deployment' as const

/** Pending doc201 renewal submissions older than the shared 3-day SLA
 *  (RENEWAL_AGING_THRESHOLD_DAYS — the same constant the daily
 *  doc201_renewal.aging admin nudge fires on). The nudge is one notification;
 *  this is the browsable per-submission list behind it. */
export const doc201RenewalAgingRule: AnomalyRule = {
  key: KEY,
  label: LABEL,
  classification: CLASSIFICATION,

  async compute({ supabase, today }): Promise<AnomalyResult> {
    try {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const { data, error } = await (supabase as any)
        .from('doc201_renewal_submissions')
        .select(
          'id, employee_id, submitted_at, employees!employee_id(full_name, guard_code), document_types!document_type_id(label), detachments!detachment_id(name)',
        )
        .eq('status', 'pending') // idx_drs_status_submitted
        .order('submitted_at', { ascending: true })
        .limit(200)
      if (error) throw error

      const items: AnomalyItem[] = ((data ?? []) as any[])
        .map((r) => ({ r, age: diffDaysPHT(phtDateOf(r.submitted_at), today) }))
        .filter(({ age }) => age > RENEWAL_AGING_THRESHOLD_DAYS)
        .map(({ r, age }) => ({
          id: r.id as string,
          name: `${r.employees?.full_name ?? '(unknown)'} — ${r.document_types?.label ?? 'document'}`,
          subText: `waiting ${age}d${r.detachments?.name ? ` · ${r.detachments.name}` : ''}`,
          href: `/dashboard/admin/deployment/expiring-files?tab=renewals&remp=${r.employee_id}`,
          severity: age > RENEWAL_AGING_THRESHOLD_DAYS * 4 ? 'danger' : 'warn',
        }))

      const count = items.length
      return {
        key: KEY,
        label: LABEL,
        classification: CLASSIFICATION,
        count,
        severity: count > 0 ? 'warn' : 'ok',
        items,
        drillHref: DRILL,
        subtitle: count > 0 ? `pending > ${RENEWAL_AGING_THRESHOLD_DAYS} days awaiting admin verification` : undefined,
      }
    } catch (e) {
      console.error('[anomalies] doc201-renewal-aging failed', e)
      return {
        key: KEY,
        label: LABEL,
        classification: CLASSIFICATION,
        count: 0,
        severity: 'ok',
        items: [],
        drillHref: DRILL,
        unavailable: true,
      }
    }
  },
}
