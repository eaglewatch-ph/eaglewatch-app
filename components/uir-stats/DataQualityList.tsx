'use client'
// components/uir-stats/DataQualityList.tsx — the gaps worth fixing, each with the way to
// fix it. Every count is INSIDE the current filter, so the card says "in this view" and
// never claims to be an org-wide audit. Only two of the gaps map to a filter the numbers
// engine can express; the rest link to the master list that owns the fix, and gaps with a
// zero count are omitted rather than shown as a row of noughts.
import { useMemo } from 'react'
import Link from 'next/link'
import { fmtInt, fmtPct, sentenceCase } from '@/lib/uir-stats/format'
import type { UirStatsResult } from '@/lib/uir-stats/types'
import type { Drill } from '@/lib/uir-stats/view'
import { TAP_MD, TAP_ROW_MD } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'
import { ChartCard, type ChartTable } from '@/components/stats/ChartCard'

type Props = {
  result: UirStatsResult
  isAdmin: boolean
  showTable: boolean
  onToggleTable: (id: string) => void
  onViewAll?: (id: string) => void
  onDrill?: (card: string, drill: Drill[]) => void
}

/**
 * The seven checks, in card order, named by their `data_quality` field. Exported so the
 * Data quality SECTION headline ("7 gaps", spec §7 row 9) can count them without a second
 * list that could drift from this one.
 */
export const DQ_GAP_KEYS = ['no_risk', 'no_gps', 'gps_far', 'late_gt24h', 'future_incident', 'unlinked_mcdo_sites', 'sites_without_sa'] as const

export function countDataQualityGaps(q: UirStatsResult['data_quality']): number {
  return DQ_GAP_KEYS.filter((k) => q[k] > 0).length
}

type Gap = {
  key: string
  label: string
  n: number
  detail: string
  /** Set when the numbers engine can express this gap as a filter. */
  drill?: Drill[]
  /** Set when the fix lives on another page. Admin-only pages are marked. */
  href?: string
  hrefLabel?: string
  adminOnly?: boolean
}

export function DataQualityList({ result, isAdmin, showTable, onToggleTable, onViewAll, onDrill }: Props) {
  const q = result.data_quality
  const gaps = useMemo<Gap[]>(() => ([
    { key: 'no_risk', label: 'No risk code', n: q.no_risk, drill: [{ key: 'risk' as const, value: 'none' }],
      detail: 'Filed without a B/R/O/G code, so they fall out of every criticality figure.' },
    { key: 'no_gps', label: 'No GPS', n: q.no_gps, drill: [{ key: 'gps' as const, value: '0' }],
      detail: 'No location was captured when the report was filed.' },
    { key: 'gps_far', label: 'GPS far from the site', n: q.gps_far,
      detail: `More than 500 m from the site's mapped position, of ${fmtInt(q.gps_measured)} that could be measured. Only sites with rooftop-grade coordinates are checked.`,
      href: '/dashboard/admin/clients/detachments?view=map', hrefLabel: 'Open the map', adminOnly: true },
    { key: 'late_gt24h', label: 'Filed more than 24 h late', n: q.late_gt24h,
      detail: 'The gap between the incident and the filing is over a day.' },
    { key: 'future_incident', label: 'Incident time after the filing time', n: q.future_incident,
      detail: 'The entered incident time is later than when the report was submitted — a typo in the time field.' },
    { key: 'unlinked_mcdo', label: "McDonald's sites with no store record", n: q.unlinked_mcdo_sites,
      detail: `${fmtInt(q.unlinked_mcdo_uirs)} reports at these sites cannot be cut by region or PC until the store record is linked.`,
      href: '/dashboard/admin/clients/detachments', hrefLabel: 'Open the store directory', adminOnly: true },
    { key: 'sites_without_sa', label: 'Sites with no Security Assistant', n: q.sites_without_sa,
      detail: `${fmtInt(q.pending_without_sa)} waiting reports at these sites have nobody assigned to them.`,
      href: '/dashboard/admin/clients/detachments', hrefLabel: 'Open the site list', adminOnly: true },
  ]).filter((g) => g.n > 0), [q])

  const table: ChartTable = { columns: ['Gap', 'Rows'], rows: gaps.map((g) => [g.label, g.n]) }

  return (
    <ChartCard id="dq" title="Gaps worth fixing" tag="internal" table={table} showTable={showTable}
      onToggleTable={onToggleTable} onViewAll={onViewAll} state="ready"
      hint={<span>Everything here is counted inside the filters above, not across the whole org.</span>}
      summary={gaps.length === 0
        ? 'Every completeness check passes for the reports in this view.'
        : `${fmtInt(gaps.length)} completeness checks have something outstanding; the largest is ${sentenceCase(gaps[0].label)} at ${fmtInt(gaps[0].n)}.`}>
      {gaps.length === 0 ? (
        <p className="py-6 text-center text-sm text-gray-600">Nothing to fix in this view — every check passes.</p>
      ) : (
        <ul className="grid grid-cols-1 divide-y">
          {gaps.map((g) => {
            const body = (
              <>
                <span className="flex items-baseline gap-2">
                  <span className="text-[13px] font-medium">{g.label}</span>
                  <span className="text-[13px] font-semibold tabular-nums text-amber-800">{fmtInt(g.n)}</span>
                  {g.key !== 'unlinked_mcdo' && g.key !== 'sites_without_sa' && (
                    <span className="text-xs text-gray-500">
                      {g.key === 'gps_far' ? `of ${fmtInt(q.gps_measured)}` : fmtPct(g.n, q.total)}
                    </span>
                  )}
                </span>
                <span className="block text-xs text-gray-500">{g.detail}</span>
              </>
            )
            return (
              <li key={g.key} data-testid={`dq-${g.key}`} className="py-2">
                {g.drill && onDrill ? (
                  <button type="button" onClick={() => onDrill('dq', g.drill!)}
                    className={cn(TAP_ROW_MD, 'w-full rounded px-1 text-left hover:bg-gray-50')}>{body}</button>
                ) : (
                  <div className="px-1">{body}</div>
                )}
                {g.href && (!g.adminOnly || isAdmin) && (
                  <Link href={g.href} className={cn(TAP_MD, 'ml-1 inline-flex items-center text-xs font-medium text-blue-700 hover:underline')}>
                    {g.hrefLabel} →
                  </Link>
                )}
              </li>
            )
          })}
        </ul>
      )}
    </ChartCard>
  )
}
