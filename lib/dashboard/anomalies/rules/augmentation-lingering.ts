import type { AnomalyRule, AnomalyResult, AnomalyItem } from '../types'
import { addDaysPHT, diffDaysPHT } from '@/lib/datetime/pht'

const RULE_KEY = 'augmentation-lingering'
const RULE_LABEL = 'Augmentations lingering >30 days'
const DRILL_HREF = '/dashboard/admin/anomalies/augmentation-lingering'
const CLASSIFICATION = 'deployment' as const
const LINGER_THRESHOLD_DAYS = 30
const CANDIDATE_CAP = 200

function unavailableResult(): AnomalyResult {
  return {
    key: RULE_KEY,
    label: RULE_LABEL,
    classification: CLASSIFICATION,
    count: 0,
    severity: 'ok',
    items: [],
    drillHref: DRILL_HREF,
    unavailable: true,
  }
}

// Approved temporary augmentations still open (completed_at IS NULL) whose
// report_date (range start) is more than 30 days in the past. These have
// quietly become permanent-in-practice — flag them so an admin converts the
// augmentation into a permanent IDOF line instead of endlessly renewing it.
export const augmentationLingeringRule: AnomalyRule = {
  key: RULE_KEY,
  label: RULE_LABEL,
  classification: CLASSIFICATION,

  async compute({ supabase, today }): Promise<AnomalyResult> {
    try {
      const cutoff = addDaysPHT(today, -LINGER_THRESHOLD_DAYS)

      const { data, error } = await (supabase as any)
        .from('augmentation_reports')
        .select(
          'id, report_date, detachment_id, tenant_name, ' +
            'detachment:detachments!detachment_id(name), ' +
            'augmenting_guard:employees!augmenting_guard_id(full_name)',
        )
        .eq('review_status', 'approved')
        .eq('report_kind', 'augmentation')
        .is('completed_at', null)
        .lt('report_date', cutoff)
        .order('report_date', { ascending: true })
        .limit(CANDIDATE_CAP)

      if (error) return unavailableResult()

      const rows = (data ?? []) as {
        id: string
        report_date: string
        detachment_id: string
        tenant_name: string | null
        detachment: { name: string | null } | null
        augmenting_guard: { full_name: string | null } | null
      }[]

      if (rows.length === CANDIDATE_CAP) {
        console.warn('[anomalies] candidate list hit the row cap — results may be truncated', {
          ruleKey: RULE_KEY,
          cap: CANDIDATE_CAP,
        })
      }

      const items: AnomalyItem[] = rows.map((r) => {
        const daysActive = diffDaysPHT(r.report_date, today)
        const guardName = r.augmenting_guard?.full_name ?? null
        // Tenant (20260925100000) — optional, appended inline when present;
        // AnomalyListPage has only Name/Detail columns, so it joins the
        // subText detail string. Blank is never flagged (decision 1).
        const tenantName = r.tenant_name ?? null
        return {
          id: r.id,
          name: r.detachment?.name ?? '(unknown detachment)',
          subText: `Active ${daysActive} days${guardName ? ' · ' + guardName : ''}${tenantName ? ' · ' + tenantName : ''}`,
          // Convert-to-permanent-IDOF shortcut — wired up by PR5c Task 5c-8,
          // which teaches the "new IDOF" page to consume ?fromAugmentation=.
          href: `/dashboard/admin/clients/detachments/${r.detachment_id}/idofs/new?fromAugmentation=${r.id}`,
          severity: 'warn',
        }
      })

      const count = items.length
      return {
        key: RULE_KEY,
        label: RULE_LABEL,
        classification: CLASSIFICATION,
        count,
        severity: count > 0 ? 'warn' : 'ok',
        items,
        drillHref: DRILL_HREF,
        subtitle: count > 0 ? 'Consider converting to a permanent IDOF' : undefined,
      }
    } catch {
      return unavailableResult()
    }
  },
}
