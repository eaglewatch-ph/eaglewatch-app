'use client'
// components/uir-stats/WaterfallCard.tsx — where the pending pile went over the period.
// The numbers come from a SECOND, period-unbounded pass over the filtered set, so this
// card deliberately IGNORES the status chips: a waterfall filtered to `pending` would
// report zero approvals and still look like a chart. The hint says so out loud.
import { useMemo } from 'react'
import { fmtInt } from '@/lib/uir-stats/format'
import type { UirStatsResult } from '@/lib/uir-stats/types'
import type { Drill } from '@/lib/uir-stats/view'
import { waterfallBarDrill, type WaterfallBarId } from '@/lib/uir-stats/waterfall-bars'
import { Waterfall, type WaterfallRow } from './charts/Waterfall'
import { ChartCard, type ChartTable } from '@/components/stats/ChartCard'

type Props = {
  result: UirStatsResult
  statusFiltered: boolean
  showTable: boolean
  onToggleTable: (id: string) => void
  onViewAll?: (id: string) => void
  /** Opens the drawer already drilled to one bar. Without it the bars stay static. */
  onDrill?: (card: string, drill: Drill[]) => void
}

export function WaterfallCard({ result, statusFiltered, showTable, onToggleTable, onViewAll, onDrill }: Props) {
  const w = result.backlog.waterfall
  const { rows, table } = useMemo(() => {
    // Each movement bar floats: `base` is where it starts, `delta` is its height.
    const afterNew = w.opening + w.new
    const afterApproved = afterNew - w.approved
    const afterRejected = afterApproved - w.rejected
    // The chart is always at drill level 0 — it is drawn on the dashboard, not inside the
    // drawer — so the trail is empty and all three movement bars are offered. The drawer
    // passes its own trail to the same helper and withdraws them together.
    const activate = (id: WaterfallBarId, announce: string): WaterfallRow['activate'] => {
      if (!onDrill) return undefined
      const drill = waterfallBarDrill(id)
      if (!drill) return undefined
      return { announce, onSelect: () => onDrill('waterfall', [...drill]) }
    }
    const rows: WaterfallRow[] = [
      { label: 'Opening', base: 0, delta: w.opening, display: w.opening, kind: 'total' },
      { label: 'Filed', base: w.opening, delta: w.new, display: w.new, kind: 'up', activate: activate('filed', `Filed in period, ${fmtInt(w.new)} UIRs. Open the list.`) },
      { label: 'Approved', base: afterApproved, delta: w.approved, display: -w.approved, kind: 'down', activate: activate('approved', `Approved, ${fmtInt(w.approved)} UIRs. Open the list.`) },
      { label: 'Rejected', base: afterRejected, delta: w.rejected, display: -w.rejected, kind: 'down', activate: activate('rejected', `Rejected, ${fmtInt(w.rejected)} UIRs. Open the list.`) },
    ]
    if (w.other !== 0) {
      const base = Math.min(afterRejected, afterRejected + w.other)
      rows.push({ label: 'Other', base, delta: Math.abs(w.other), display: w.other, kind: w.other > 0 ? 'up' : 'down' })
    }
    rows.push({ label: 'Closing', base: 0, delta: w.closing, display: w.closing, kind: 'total' })
    const table: ChartTable = {
      columns: ['Movement', 'UIRs'],
      rows: [['Opening backlog', w.opening], ['Filed in period', w.new], ['Approved', -w.approved], ['Rejected', -w.rejected],
        ...(w.other !== 0 ? [['Unaccounted', w.other] as (string | number)[]] : []), ['Closing backlog', w.closing]],
    }
    return { rows, table }
  }, [w, onDrill])

  return (
    <ChartCard id="waterfall" title="Where the backlog went" tag="internal" table={table} showTable={showTable}
      onToggleTable={onToggleTable} onViewAll={onViewAll} state={w.opening + w.new > 0 ? 'ready' : 'empty'}
      hint={<span>{statusFiltered ? 'Ignores the status filter — a backlog needs every status to balance. ' : 'Opening plus filed, less approved and rejected, equals closing. '}Closing is the pile as it stood at the END of the period, so it is larger than today&apos;s pending count.</span>}
      summary={`The pending pile started at ${fmtInt(w.opening)}, took in ${fmtInt(w.new)} new reports, cleared ${fmtInt(w.approved + w.rejected)}, and ended at ${fmtInt(w.closing)}.${onDrill ? ' The filed, approved and rejected bars open the reports behind them; the opening, closing and unaccounted bars are not lists.' : ''}`}>
      <Waterfall rows={rows} height={260} />
      {w.other !== 0 && (
        <p role="alert" className="rounded-md bg-amber-50 p-2 text-xs text-amber-800">
          {fmtInt(Math.abs(w.other))} report{Math.abs(w.other) === 1 ? '' : 's'} left the pending pile without being approved or rejected — most likely returned for revision. The bars still balance.
        </p>
      )}
    </ChartCard>
  )
}
