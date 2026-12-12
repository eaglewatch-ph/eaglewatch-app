import { ChartCard } from '@/components/stats/ChartCard'
import { fmtInt } from '@/lib/ci-stats/format'
import type { CalibrationRow } from '@/lib/ci-stats/types'

/** Per SA with ≥ 5 incidents: median of each scale. Flagged when agency median ≤ 1.5, or the spread on one scale ≥ 5 points (spec §5). */
export function calibrationFlags(rows: CalibrationRow[]): string[] {
  const out: string[] = []
  // The predicate is <= 1.5, not <= 1 — "at the minimum" overstated it for a 1.5 median.
  rows.filter((r) => (r.agency_med ?? 10) <= 1.5).forEach((r) => out.push(`${r.name ?? 'An SA'} rates agency response at or near the minimum for their whole caseload (median ${r.agency_med})`))
  for (const [k, label] of [['crit_med', 'criticality'], ['agency_med', 'agency response'], ['guard_med', 'guard controllability']] as const) {
    const vals = rows.map((r) => r[k]).filter((v): v is number => v != null)
    if (vals.length >= 2 && Math.max(...vals) - Math.min(...vals) >= 5) out.push(`A ${(Math.max(...vals) - Math.min(...vals)).toFixed(1)}-point spread on ${label} — the SAs read that scale differently`)
  }
  return out
}

export function CalibrationCard({ rows, onViewAll, showTable, onToggleTable }: { rows: CalibrationRow[]; onViewAll?: (id: string) => void; showTable: boolean; onToggleTable: (id: string) => void }) {
  const flags = calibrationFlags(rows)
  const sorted = [...rows].sort((a, b) => (b.agency_med ?? 0) - (a.agency_med ?? 0))
  const table = { columns: ['SA', 'Incidents', 'Criticality median', 'Agency response median', 'Guard controllability median'], rows: sorted.map((r) => [r.name ?? 'SA', fmtInt(r.n), r.crit_med, r.agency_med, r.guard_med]) }
  return (
    <ChartCard id="calibration" title="Rating calibration" tag="internal" hint={<span>median agency response, by SA with ≥ 5 incidents</span>} table={table} showTable={showTable} onToggleTable={onToggleTable} onViewAll={onViewAll} state={rows.length ? 'ready' : 'empty'} emptyText="No SA has five or more incidents in this view." summary={flags[0] ?? `All ${rows.length} SAs with five or more incidents rate the three scales consistently.`}>
      <div className="grid gap-2">
        {/* Same 'SA' fallback as the visible label and the table — a raw r.name left an
            unnamed SA announced as the literal string "null". `agency_med` is nullable
            for the same reason and was left bare in the same label: the visible cell
            below renders it as an em dash, which is not a thing to read out, so the
            label says what the dash means. */}
        <div className="grid gap-1" role="img" aria-label={sorted.map((r) => `${r.name ?? 'SA'} ${r.agency_med ?? 'no median'} over ${r.n} incidents`).join(', ')}>
          {sorted.map((r) => (
            <div key={r.sa_id ?? r.name ?? 'x'} className="grid grid-cols-[120px_1fr_34px_36px] items-center gap-2 text-[13px]">
              <span className="truncate">{r.name ?? 'SA'}</span>
              <span className="h-4 rounded bg-gray-100"><span className="block h-full rounded bg-blue-600" style={{ width: `${((r.agency_med ?? 0) / 10) * 100}%` }} /></span>
              {/* The sample the median is over. Without it a median across 5 incidents
                  and one across 40 draw an identical bar, and the card exists to
                  compare SAs against each other. */}
              <span className="text-right text-[11px] tabular-nums text-gray-500" title={`${r.n} incidents`}>n={fmtInt(r.n)}</span>
              <b className="text-right tabular-nums">{r.agency_med ?? '—'}</b>
            </div>
          ))}
        </div>
        {flags.map((f) => <p key={f} className="rounded bg-amber-50 px-2 py-1 text-xs text-amber-900">{f}</p>)}
        <p className="text-xs text-gray-500">The anchors were rewritten in the case-hygiene release; this card is how you check the calibration took.</p>
      </div>
    </ChartCard>
  )
}
