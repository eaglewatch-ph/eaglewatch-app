import type { AnomalyRule, AnomalyResult } from '../types'
import { severityForManhourPct } from '../thresholds'
import { loadManhourDeviationData } from '@/app/dashboard/reports/securityassistant/_shared/manhour-deviation-loader'
import { getAuthUser } from '@/lib/auth'
import { effectiveAuthHrs } from '@/lib/deviations/home-summary'

const KEY = 'manhours-off-budget'
const LABEL = 'Manhours off budget'
const DRILL_HREF = '/dashboard/admin/deployment/manpower-deviation'

export const manhoursRule: AnomalyRule = {
  key: KEY,
  label: LABEL,
  classification: 'manhour',

  async compute({ supabase }): Promise<AnomalyResult> {
    const stub: AnomalyResult = {
      key: KEY,
      label: LABEL,
      classification: 'manhour',
      count: 0,
      severity: 'ok',
      items: [],
      drillHref: DRILL_HREF,
      unavailable: true,
    }

    try {
      const user = await getAuthUser()

      const result = await loadManhourDeviationData({
        supabase,
        userId: user?.id ?? '',
        isAdmin: true,
        isSA: false,
        clientName: null,
        detFilter: undefined,
        defaultPeriodMode: 'last30',
        // Only the hours are read below: skip SA buckets, DC headings, drift and the full-row idof read.
        lean: true,
      })

      const items = result.blocks.flatMap((block) => {
        // Judged against permanent + temporary authorization (owner decision
        // 2026-09-24) — an approved augmentation is not "off budget".
        const eff = effectiveAuthHrs(block)
        const authorized = eff.ds + eff.ns
        const temporary = (block.dsTempHrs ?? 0) + (block.nsTempHrs ?? 0)
        const actual = block.dsActualHrs + block.nsActualHrs

        // A permanent line a temporary reduction took to ZERO is not "no IDOF":
        // any hours worked there are unauthorized, so they alarm outright
        // (a percentage over a zero requirement is undefined, not 0).
        const permanent = block.dsAuthHrs + block.nsAuthHrs
        if (authorized <= 0.0001) {
          if (permanent <= 0.0001 || actual <= 0.05) return []
          return [
            {
              id: block.id,
              name: block.name,
              subText: `${Math.round(actual)}h worked vs 0h authorized (temporarily reduced to zero)`,
              href: DRILL_HREF,
              severity: 'danger' as const,
            },
          ]
        }

        const pct = ((actual - authorized) / authorized) * 100
        const sev = severityForManhourPct(pct)

        if (sev === 'ok') return []

        const sign = pct >= 0 ? '+' : ''
        return [
          {
            id: block.id,
            name: block.name,
            subText: `${Math.round(actual)}h vs ${Math.round(authorized)}h authorized${Math.abs(temporary) > 0.05 ? ` (incl. ${temporary > 0 ? '+' : ''}${Math.round(temporary)}h temporary)` : ''} (${sign}${Math.round(pct)}%)`,
            href: DRILL_HREF,
            severity: sev,
          },
        ]
      })

      const count = items.length
      const hasDanger = items.some((i) => i.severity === 'danger')
      const hasWarn = items.some((i) => i.severity === 'warn')
      const severity = hasDanger ? 'danger' : hasWarn ? 'warn' : 'ok'

      return {
        key: KEY,
        label: LABEL,
        classification: 'manhour',
        count,
        severity,
        items,
        drillHref: DRILL_HREF,
      }
    } catch {
      return stub
    }
  },
}
