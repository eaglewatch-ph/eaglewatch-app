// Row layout mirrors GuardCtrlByType.tsx: a label, a thin bar, a value — here
// repeated three times per site (photo / video / GPS).
import { ChartCard } from '@/components/stats/ChartCard'
import { TAP_ROW_MD } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'
import { fmtInt, fmtPctRound } from '@/lib/ci-stats/format'
import type { CiStatsResult } from '@/lib/ci-stats/types'

type EvidenceRow = CiStatsResult['evidence_by_site'][number]
const METRICS = [['photo_rate', 'Photo', 'bg-blue-600'], ['video_rate', 'Video', 'bg-violet-600'], ['gps_rate', 'GPS', 'bg-emerald-600']] as const

const SHOWN = 12
/**
 * The fewest incidents a site needs before its attach RATE is ranked against
 * other sites. Not copied from the uir-stats sibling, which uses 10: critical
 * incidents are two orders of magnitude rarer than UIRs, and a floor of 10 would
 * rank NOTHING here, ever. Measured on production 2026-09-15 — 103 incidents over
 * the trailing year across 54 sites, a median of ONE per site and a maximum of
 * five; a floor of 3 leaves 17 sites rankable over a year and 7 over the default
 * 90-day window, while a floor of 5 leaves none.
 *
 * Three is still a small sample — a rate over it can only be 0, 33, 67 or 100 % —
 * which is exactly why the incident count sits beside every bar rather than in a
 * tooltip. The point of the ranking is to find a site attaching nothing, not to
 * separate 71 % from 77 %.
 */
const MIN_INCIDENTS = 3

export function EvidenceBySite({ rows, target, onPickSite, onViewAll, showTable, onToggleTable }: {
  rows: CiStatsResult['evidence_by_site']
  /** The LIVE admin-edited photo target, threaded from the page — never a local
   *  constant. Reading one here is how this card and TargetsCard would come to
   *  quote two different photo targets on the same screen. */
  target: number
  onPickSite?: (detachmentId: string) => void
  onViewAll?: (id: string) => void
  showTable: boolean
  onToggleTable: (id: string) => void
}) {
  // Two orderings, and which one is on screen is stated in the hint. Worst-first
  // over the sites big enough to rank is the question this card exists to answer
  // ("whose reports will the client question first"); busiest-first is the
  // fallback when nothing clears the floor, which is most 30-day windows.
  const rankable = rows.filter((r) => r.n >= MIN_INCIDENTS)
  const ranked = rankable.length > 0
  const shown = ranked
    ? [...rankable].sort((a, b) => a.photo_rate - b.photo_rate || b.n - a.n).slice(0, SHOWN)
    : [...rows].sort((a, b) => b.n - a.n).slice(0, SHOWN)
  const below = rankable.filter((r) => r.photo_rate < target).length
  // The twin carries the ranking the chart is showing, plus every site — a superset,
  // ordered the same way, so a reader who cannot see the bars gets the same answer
  // first and the long tail after it.
  const table = {
    columns: ['Site', 'Incidents', 'Photo rate', 'Video rate', 'GPS rate'],
    rows: [...rows]
      .sort((a, b) => (b.n >= MIN_INCIDENTS ? 1 : 0) - (a.n >= MIN_INCIDENTS ? 1 : 0) || a.photo_rate - b.photo_rate || b.n - a.n)
      .map((r) => [r.site, r.n, fmtPctRound(r.photo_rate), fmtPctRound(r.video_rate), fmtPctRound(r.gps_rate)]),
  }
  const pct = Math.round(target * 100)
  return (
    <ChartCard id="evidence" title="Evidence by site" tag="client"
      hint={<span>photo · video · GPS attach rate · {ranked ? `lowest photo rate first · sites with ${MIN_INCIDENTS}+ incidents` : 'busiest first'} · {shown.length < rows.length ? `${shown.length} of ${rows.length} sites` : `${rows.length} site${rows.length === 1 ? '' : 's'}`} · table shows all</span>}
      table={table} showTable={showTable} onToggleTable={onToggleTable} onViewAll={onViewAll}
      state={rows.length ? 'ready' : 'empty'} emptyText="No sites in this view."
      summary={ranked
        ? `${fmtInt(below)} of ${fmtInt(rankable.length)} sites with ${MIN_INCIDENTS} or more incidents are below the ${pct} % photo target; the lowest is ${shown[0].site} at ${fmtPctRound(shown[0].photo_rate)} over ${fmtInt(shown[0].n)} incidents.`
        : `No site has ${MIN_INCIDENTS} or more incidents in this view, so none can be ranked fairly; all ${fmtInt(rows.length)} are in the table, busiest first.`}>
      <div className="grid gap-2">
        {shown.map((r) => {
          const body = (
            <>
              <span className="truncate">{r.site} <span className="text-gray-400">({fmtInt(r.n)})</span></span>
              <div className="grid gap-0.5">
                {METRICS.map(([key, label, color]) => {
                  const v = r[key as keyof EvidenceRow] as number
                  // Only the photo rate has a target to miss — it is the one the
                  // admin sets and the one TargetsCard reports. Amber below it,
                  // matching the uir-stats sibling; video and GPS keep their own
                  // colour because there is no line for them to fall under.
                  const missed = key === 'photo_rate' && ranked && r.n >= MIN_INCIDENTS && v < target
                  return (
                    <div key={key} className="grid grid-cols-[36px_1fr_44px] items-center gap-1.5">
                      <span className="text-[10px] text-gray-500">{label}</span>
                      <span className="h-2 rounded bg-gray-100"><span className={`block h-full rounded ${missed ? 'bg-amber-600' : color}`} style={{ width: `${v * 100}%` }} /></span>
                      <span className={cn('text-right text-[11px] tabular-nums', missed ? 'font-semibold text-amber-700' : 'text-gray-600')}>{fmtPctRound(v)}</span>
                    </div>
                  )
                })}
              </div>
            </>
          )
          const cls = 'grid grid-cols-[minmax(0,140px)_1fr] items-center gap-2 text-[13px]'
          // A site with no detachment record has nothing to drill INTO — `det=''`
          // serializes away and the drill returns the unchanged cohort under an
          // extra breadcrumb, which is the defect #1142 fixed in the drawer.
          return onPickSite && r.detachment_id
            ? <button key={r.detachment_id} type="button" onClick={() => onPickSite(r.detachment_id as string)} title={`${r.site} — open the ${r.n} incidents behind this`} className={cn(cls, TAP_ROW_MD, 'w-full rounded px-1 text-left hover:bg-gray-50')}>{body}</button>
            : <div key={r.detachment_id ?? r.site} className={cls}>{body}</div>
        })}
        <p className="text-xs text-gray-500">
          {ranked
            ? `Below the ${pct} % photo target is amber. A site with low photo evidence is a site whose reports the client will question first — but read the incident count beside it: at ${MIN_INCIDENTS} incidents a rate moves a third at a time.`
            : `Too few incidents per site to rank rates fairly, so these are the busiest sites instead. Ranking needs ${MIN_INCIDENTS} incidents at one site; try a wider period.`}
        </p>
      </div>
    </ChartCard>
  )
}
