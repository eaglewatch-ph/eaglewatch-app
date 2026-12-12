import { ChartCard } from '@/components/stats/ChartCard'
import { AGE_BUCKET_LABEL, fmtInt } from '@/lib/ci-stats/format'
import type { CiStatsNow } from '@/lib/ci-stats/types'
// MEASURED against the bg-gray-100 track these sit on (WCAG 2.1 SC 1.4.11 wants 3:1
// for a graphical object against what is adjacent to it). The old ramp was
// gray-300 / gray-400 / amber-400 / amber-600 and NOT ONE of the four reached it:
// 1.34, 2.31, 1.52 and 2.89 to 1 — the first bar was a light grey bar on a light grey
// track. These four are 4.39, 9.37, 4.56 and 8.24. Adjacent bands are still close in
// luminance (1.8–2.1), which is acceptable here and only here: every bar carries its
// own text label and its own count, so the colour is a second encoding of something
// already written down, not the only way to tell two bars apart.
const KEYS = [['lt7', AGE_BUCKET_LABEL.lt7, 'bg-gray-500'], ['d7_14', AGE_BUCKET_LABEL.d7_14, 'bg-gray-700'], ['d14_30', AGE_BUCKET_LABEL.d14_30, 'bg-amber-700'], ['gt30', AGE_BUCKET_LABEL.gt30, 'bg-amber-900']] as const
export function AgeBuckets({ buckets, onViewAll, showTable, onToggleTable }: { buckets: CiStatsNow['age_buckets']; onViewAll?: (id: string) => void; showTable: boolean; onToggleTable: (id: string) => void }) {
  const max = Math.max(1, ...KEYS.map(([k]) => buckets[k]))
  const table = { columns: ['Age', 'Open cases'], rows: KEYS.map(([k, l]) => [l, fmtInt(buckets[k])]) }
  return (
    <ChartCard id="ages" title="Open cases by age" tag="internal" hint={<span>grey → amber</span>} table={table} showTable={showTable} onToggleTable={onToggleTable} onViewAll={onViewAll} summary={`${fmtInt(buckets.gt30)} open cases are older than 30 days.`}>
      <div className="grid gap-1.5" role="img" aria-label={KEYS.map(([k, l]) => `${l} ${fmtInt(buckets[k])}`).join(', ')}>
        {KEYS.map(([k, l, bg]) => (
          <div key={k} className="grid grid-cols-[96px_1fr_40px] items-center gap-2 text-[13px]"><span>{l}</span><span className="h-4 rounded bg-gray-100"><span className={`block h-full rounded ${bg}`} style={{ width: `${(buckets[k] / max) * 100}%` }} /></span><b className="text-right tabular-nums">{fmtInt(buckets[k])}</b></div>
        ))}
      </div>
    </ChartCard>
  )
}
