'use client'
// Prose spec (plan Task 11b Step 4): three tiles (hours total, median per
// incident, missing count) + HealthBarChart of by_period hours + top-3
// by_type line + the missing_list as links (first 10, "and N more"). Same
// ChartCard + table-twin shape as the rest of this unit. `hours_total` /
// `by_type` hours are SA-claimed time_spent, never guard_days — no D11a gate
// applies to this card.
import { useMemo } from 'react'
import Link from 'next/link'
import { HealthBarChart, type HealthBarChartRow } from '@/components/dashboard/charts/HealthBarChart'
import { ChartCard } from '@/components/stats/ChartCard'
import { KpiTile } from '@/components/uir-stats/KpiTile'
import { TAP_MD } from '@/lib/ui/tap-target'
import { bucketLabel } from '@/lib/uir-stats/series'
import { NBSP, fmtInt, fmtMins } from '@/lib/ci-stats/format'
import { effortBarDrill } from '@/lib/ci-stats/period-bars'
import type { CiDrill } from '@/lib/ci-stats/view'
import type { CiStatsResult, GroupBy } from '@/lib/ci-stats/types'

const BASE = '/dashboard/reports/securityassistant/critical-incident'
const SHOWN = 10

export function EffortCard({ effort, by, onViewAll, onDrill, showTable, onToggleTable }: {
  effort: CiStatsResult['effort']
  by: GroupBy
  onViewAll?: (id: string) => void
  /** Opens the drawer already drilled to one bar. Without it the bars stay static. */
  onDrill?: (card: string, drill: CiDrill[]) => void
  showTable: boolean
  onToggleTable: (id: string) => void
}) {
  // `bucket` rides along so a clicked bar maps back to its KEY rather than to the label
  // drawn on the axis — two buckets share a label whenever the window outruns the
  // grouping ("15 Jul" repeats once a year).
  const rows = effort.by_period.map((p) => ({ label: bucketLabel(p.bucket, by), bucket: p.bucket, hours: p.hours }))
  const top3 = [...effort.by_type].sort((a, b) => b.hours - a.hours).slice(0, 3)
  const topMax = Math.max(1, ...top3.map((t) => t.hours))
  // The twin must carry every visualisation this card renders, not just the
  // by_period bars — the card also shows a by_type breakdown and a
  // time-missing incident list, and this table is what CSV export reads.
  // One `Section` per sub-view keeps them in a single exported table without
  // inventing columns that don't apply to a given row.
  const byType = [...effort.by_type].sort((a, b) => b.hours - a.hours)
  const table = {
    columns: ['Section', 'Period', 'Type', 'Hours', 'Incident', 'Site', 'SA'],
    rows: [
      ...rows.map((r) => ['Period', r.label, null, Number(r.hours.toFixed(1)), null, null, null]),
      ...byType.map((t) => ['Type', null, t.type, Number(t.hours.toFixed(1)), null, null, null]),
      ...effort.missing_list.map((m) => ['Time missing', null, null, null, m.ref ?? m.id, m.site, m.sa]),
      // The three KPI tiles are `children`, and ChartCard swaps children OUT for this
      // table — so in table mode the totals the card exists to report were simply gone.
      ['Total', null, null, Number(effort.hours_total.toFixed(1)), null, null, null],
      ['Median per incident', null, null, effort.median_h == null ? null : Number(effort.median_h.toFixed(2)), null, null, null],
      ['Time missing', null, null, null, fmtInt(effort.missing), null, null],
      ...(effort.suspicious ? [['Time suspicious (0–1 min)', null, null, null, fmtInt(effort.suspicious), null, null]] : []),
    ],
  }
  // The one bar on these three cards that is not a count. The announce says "hours",
  // because that is what the bar is: the cohort behind it is however many incidents those
  // hours were claimed on, and `cardList('effort')` states the same figure in the same
  // units. See lib/ci-stats/period-bars.ts.
  const barActivate = useMemo(() => {
    if (!onDrill) return undefined
    return (bar: { dataKey: string; category: string; value: number; row: HealthBarChartRow }) => {
      const bucket = String(bar.row.bucket ?? '')
      if (!bucket) return null
      return {
        announce: `${bar.category}, ${bar.value.toFixed(1)} hours claimed. Open the incidents.`,
        onSelect: () => onDrill('effort', effortBarDrill(bucket)),
      }
    }
  }, [onDrill])

  const shown = effort.missing_list.slice(0, SHOWN)
  const more = effort.missing_list.length - shown.length
  return (
    <ChartCard id="effort" title="Effort" tag="internal" table={table} showTable={showTable} onToggleTable={onToggleTable} onViewAll={onViewAll} state={effort.hours_total || rows.length ? 'ready' : 'empty'} emptyText="No hours claimed in this view."
      summary={`${fmtInt(effort.hours_total)} hours claimed over ${rows.length} period${rows.length === 1 ? '' : 's'}; median ${fmtMins(effort.median_h == null ? null : effort.median_h * 60)} per incident; ${fmtInt(effort.missing)} with time missing${effort.suspicious ? `, of which ${fmtInt(effort.suspicious)} are recorded at 0–1 min` : ''}. Median among incidents with time recorded.${onDrill ? ' Each bar opens the incidents behind it.' : ''}`}>
      <div className="grid gap-3">
        <div className="grid grid-cols-3 gap-2">
          <KpiTile label="Hours claimed" value={fmtInt(effort.hours_total)} unit="h" />
          <KpiTile label="Median per incident" value={fmtMins(effort.median_h == null ? null : effort.median_h * 60)} sub={effort.missing ? `time recorded only · ${fmtInt(effort.missing)} excluded` : undefined} />
          <KpiTile label="Time missing" value={fmtInt(effort.missing)} sub={effort.suspicious ? `${effort.suspicious} at 0–1 min` : undefined} tone={effort.missing ? 'warn' : 'default'} />
        </div>
        {rows.length > 0 && (
          /* Deliberately NOT wrapped in `role="img"`, which these bars carried before they
             became controls: that role declares its whole subtree presentational, and a
             focusable control inside one can be tabbed to and not read. The totals it
             carried are in the sr-only `summary` above. The top-types block below keeps
             its own `role="img"` — those bars are plain divs and are not controls. */
          <HealthBarChart rows={rows} xKey="label" series={[{ dataKey: 'hours', label: 'Hours', color: '#2563eb' }]} height={160} barActivate={barActivate} />
        )}
        {top3.length > 0 && (
          <div className="grid gap-1" role="img" aria-label={`Top types by hours claimed: ${top3.map((t) => `${t.type} ${t.hours.toFixed(1)} h`).join(', ')}`}>
            {top3.map((t) => (
              <div key={t.type} className="grid grid-cols-[minmax(0,160px)_1fr_56px] items-center gap-2 text-[13px]">
                <span className="truncate">{t.type}</span>
                <span className="h-4 rounded bg-gray-100"><span className="block h-full rounded bg-violet-600" style={{ width: `${(t.hours / topMax) * 100}%` }} /></span>
                <span className="text-right tabular-nums">{t.hours.toFixed(1)}{NBSP}h</span>
              </div>
            ))}
          </div>
        )}
        {shown.length > 0 && (
          <div className="text-xs text-gray-600">
            <span className="font-semibold text-gray-700">Time missing: </span>
            {shown.map((m, i) => (
              <span key={m.id}>
                {i > 0 && ', '}
                <Link href={`${BASE}/${m.id}`} className={`${TAP_MD} inline-flex items-center text-blue-700 hover:underline`}>{m.ref ?? m.id.slice(0, 8)}</Link>
              </span>
            ))}
            {more > 0 && <span> and {more} more</span>}
          </div>
        )}
      </div>
    </ChartCard>
  )
}
