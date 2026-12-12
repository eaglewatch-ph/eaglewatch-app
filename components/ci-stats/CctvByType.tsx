// Requests by type — reuses GuardCtrlByType's bar-list layout, with
// requested/given columns instead of a controllable share (plan Task 11a Step 3
// parenthetical).
import { ChartCard } from '@/components/stats/ChartCard'
import { fmtInt } from '@/lib/ci-stats/format'
import type { CiStatsResult } from '@/lib/ci-stats/types'
export function CctvByType({ rows, onViewAll, showTable, onToggleTable }: { rows: CiStatsResult['cctv']['by_type']; onViewAll?: (id: string) => void; showTable: boolean; onToggleTable: (id: string) => void }) {
  // `requested`, `form` and `given` are INDEPENDENT flags per type, not nested stages —
  // and unlike the funnel, ci_stats' `by_type` carries no `requested_given` to nest
  // them with. So this card can state the three counts and nothing else: dividing given
  // by requested printed "200 % given" for one request with two hand-overs, and the
  // overlay drawn from the same pair ran past the end of its own requested bar. Two bars
  // on one scale say the same thing truthfully — a longer `given` bar IS the anomaly,
  // drawn rather than computed into an impossible percentage.
  const sorted = [...rows].filter((r) => r.requested > 0).sort((a, b) => b.requested - a.requested)
  const max = Math.max(1, ...sorted.map((r) => Math.max(r.requested, r.given)))
  const shown = sorted.slice(0, 12)
  const table = { columns: ['Type', 'Requested', 'Form on file', 'Given to police'], rows: sorted.map((r) => [r.type, fmtInt(r.requested), fmtInt(r.form), fmtInt(r.given)]) }
  return (
    <ChartCard id="cctv_type" title="CCTV requests by type" tag="client" hint={<span>upper bar = requested · lower = given to police · {sorted.length > 12 ? `top 12 of ${sorted.length} types` : `${sorted.length} type${sorted.length === 1 ? '' : 's'}`} · table shows all</span>} table={table} showTable={showTable} onToggleTable={onToggleTable} onViewAll={onViewAll} state={sorted.length ? 'ready' : 'empty'} emptyText="No CCTV requests in this view."
      summary={`${sorted[0]?.type ?? 'No type'} has the most CCTV requests (${fmtInt(sorted[0]?.requested ?? 0)} requested, ${fmtInt(sorted[0]?.given ?? 0)} given to police). Requested, form and given are independent flags, so a type can show more given than requested.`}>
      <div className="grid gap-1.5" role="img" aria-label={shown.map((r) => `${r.type}: ${fmtInt(r.requested)} requested, ${fmtInt(r.given)} given to police`).join('; ')}>
        {shown.map((r) => (
          <div key={r.type} className="grid grid-cols-[minmax(0,160px)_1fr_110px] items-center gap-2 text-[13px]">
            <span className="truncate">{r.type}</span>
            <span className="grid gap-0.5">
              {/* MEASURED: bg-blue-200 against the bg-gray-100 track it sits on is
                  1.29:1 — the "requested" bar, which is the longer and more common of
                  the two, was very nearly invisible. (The design review called this
                  "the blue overlay pair"; the pair is fine, at 3.64:1 against each
                  other, and they are not overlaid. The defect is each bar against its
                  own TRACK.) blue-500 and blue-800 are 3.34 and 7.93 against the track
                  and 2.37 against each other, so the light-to-dark reading survives. */}
              <span className="block h-2 rounded bg-gray-100"><span className="block h-full rounded bg-blue-500" style={{ width: `${(r.requested / max) * 100}%` }} /></span>
              <span className="block h-2 rounded bg-gray-100"><span className="block h-full rounded bg-blue-800" style={{ width: `${(r.given / max) * 100}%` }} /></span>
            </span>
            <span className="text-right tabular-nums"><b>{fmtInt(r.requested)}</b> <small className="text-gray-500">{fmtInt(r.given)} given</small></span>
          </div>
        ))}
      </div>
    </ChartCard>
  )
}
