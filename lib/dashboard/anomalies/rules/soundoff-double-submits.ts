import type { AnomalyRule, AnomalyResult, AnomalyItem } from '../types'
import { diffDaysPHT, formatTimestampDatePHT, phtDateOf } from '@/lib/datetime/pht'
import { loadDuplicateGroups, type DuplicateGroup } from '@/lib/soundoff/duplicates'
import { planQuickRepeatDeletes } from '@/lib/soundoff/quick-repeats'

const KEY = 'soundoff-double-submits'
const LABEL = 'Sound-offs filed twice'
const DRILL = '/dashboard/admin/soundoff-duplicates'
const CLASSIFICATION = 'operations' as const
/** A double submit this recent means the dedup rule is still letting some through. */
const RECENT_DAYS = 7

function gapText(s: number): string {
  if (s < 60) return `${s}s apart`
  if (s < 3600) return `${Math.round(s / 60)} min apart`
  return `${(s / 3600).toFixed(1)} h apart`
}

/**
 * Same person, type and shift filed twice on one PHT day less than 6 hours
 * apart — the set the Sound-off Duplicates page opens on and the Report Tools
 * sidebar badge counts (soundoff_duplicate_groups, p_max_gap_seconds = 6h).
 * Each copy still counts in DMC/DTR until one is deleted.
 *
 * Super-admin only: the drill-down page is, and the SQL function is
 * service_role only, so this reads through the service key.
 */
export const soundoffDoubleSubmitsRule: AnomalyRule = {
  key: KEY,
  label: LABEL,
  classification: CLASSIFICATION,
  superAdminOnly: true,

  async compute({ today }): Promise<AnomalyResult> {
    let groups: DuplicateGroup[]
    try {
      groups = await loadDuplicateGroups({ likelyOnly: true })
    } catch {
      return { key: KEY, label: LABEL, classification: CLASSIFICATION, count: 0, severity: 'ok', items: [], drillHref: DRILL, unavailable: true }
    }

    const items: AnomalyItem[] = groups.map((g) => {
      const first = g.soundoffs[0]
      const day = phtDateOf(first.submitted_at)
      const where = g.source === 'sa' ? 'SA sound-off' : (g.detachment_name ?? 'Unknown site')
      return {
        id: `${g.source}:${first.id}`,
        name: g.person_name,
        href: DRILL,
        subText: `${where} · ${first.type} · ${formatTimestampDatePHT(first.submitted_at, { month: 'short' })} · ${g.soundoffs.length} copies ${gapText(g.gap_seconds)}`,
        severity: diffDaysPHT(day, today) <= RECENT_DAYS ? 'danger' : 'warn',
      }
    })

    const count = items.length
    const recent = items.filter((i) => i.severity === 'danger').length
    // Same planner as the page's bulk button (edited groups excluded), so the
    // card never promises a one-click cleanup the page won't offer.
    const quick = new Set(planQuickRepeatDeletes(groups).map((p) => p.keptId)).size
    return {
      key: KEY,
      label: LABEL,
      classification: CLASSIFICATION,
      count,
      severity: recent > 0 ? 'danger' : count > 0 ? 'warn' : 'ok',
      items,
      drillHref: DRILL,
      subtitle:
        recent > 0
          ? `${recent} in the last ${RECENT_DAYS} days — the dedup rule is still letting some through`
          : quick > 0
            ? `${quick} sent again within a minute — clear them in one click`
            : count > 0
              ? 'Each copy still counts in DMC until one is deleted'
              : undefined,
    }
  },
}
