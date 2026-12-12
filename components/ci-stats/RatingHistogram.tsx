import { ChartCard } from '@/components/stats/ChartCard'
import { BAR_TRACK } from '@/components/stats/bar-track'
import { TAP_MD } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'
import type { CritBand, Hist } from '@/lib/ci-stats/types'
import { BAND_LABEL, BAND_RANGE } from '@/lib/ci-stats/format'
import { INCIDENT_RATING_ANCHORS, type IncidentRatingKey } from '@/types/reports'

// Derived from the shared BAND_RANGE/BAND_LABEL (lib/ci-stats/format.ts) rather
// than hand-rolled — a boundary or label change there must not silently leave
// this filter chip summing a different range than critBand()/ResolutionByBand.
const BANDS = (Object.keys(BAND_RANGE) as CritBand[]).map((key) => ({ key, label: BAND_LABEL[key], from: BAND_RANGE[key][0], to: BAND_RANGE[key][1] }))
type Props = { id: string; title: string; scale: IncidentRatingKey; hist: Hist; bands?: boolean; lowLabel?: string; highLabel?: string; onPickBand?: (band: string) => void; onViewAll?: (id: string) => void; showTable: boolean; onToggleTable: (id: string) => void }

export function RatingHistogram({ id, title, scale, hist, bands = false, lowLabel, highLabel, onPickBand, onViewAll, showTable, onToggleTable }: Props) {
  const max = Math.max(1, ...hist.counts)
  const table = { columns: ['Rating', 'Anchor', 'Incidents'], rows: hist.counts.map((c, i) => [i + 1, INCIDENT_RATING_ANCHORS[scale][i], c]) }
  const ramp = (v: number) => (scale === 'criticality' ? (v >= 9 ? '#1e3a8a' : v >= 7 ? '#1d4ed8' : v >= 4 ? '#60a5fa' : '#bfdbfe') : '#2563eb')
  return (
    <ChartCard id={id} title={title} tag="client" hint={<span>median {hist.median == null ? '—' : hist.median.toFixed(1)} · n {hist.n.toLocaleString('en-PH')}</span>} table={table} showTable={showTable} onToggleTable={onToggleTable} onViewAll={onViewAll} state={hist.n ? 'ready' : 'empty'} emptyText="No ratings in this view."
      summary={`${title}: median ${hist.median ?? '—'} over ${hist.n} incidents.`}>
      <div className="grid gap-2">
        <div className="flex h-36 items-end gap-1" role="img" aria-label={hist.counts.map((c, i) => `${i + 1}: ${c}`).join(', ')}>
          {hist.counts.map((c, i) => (
            <div key={i} className="flex h-full flex-1 flex-col items-center gap-1" title={`${i + 1} — ${INCIDENT_RATING_ANCHORS[scale][i]}: ${c}`}>
              <span className="text-[11px] tabular-nums text-gray-600">{c || ''}</span>
              <span className={BAR_TRACK}><span className="w-full rounded-t" style={{ height: `${(c / max) * 100}%`, minHeight: c ? 3 : 0, background: ramp(i + 1) }} /></span>
              <span className="text-[11px] text-gray-500">{i + 1}</span>
            </div>
          ))}
        </div>
        {(lowLabel || highLabel) && <div className="flex justify-between text-[11px] text-gray-500"><span>{lowLabel}</span><span>{highLabel}</span></div>}
        {bands && (
          <div className="grid grid-cols-2 gap-1.5 sm:grid-cols-4">
            {BANDS.map((b) => { const n = hist.counts.slice(b.from - 1, b.to).reduce((a, x) => a + x, 0); return (
              <button key={b.key} type="button" onClick={() => onPickBand?.(b.key)} className={cn(TAP_MD, 'rounded border px-2 text-left text-xs hover:border-blue-300')}><span className="block text-gray-500">{b.label}</span><b className="tabular-nums">{n}</b></button>) })}
          </div>
        )}
      </div>
    </ChartCard>
  )
}
