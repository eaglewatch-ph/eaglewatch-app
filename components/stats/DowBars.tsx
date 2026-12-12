// Shared generic block (plan Task 11b Step 2 / amendments D13).
import { ChartCard } from './ChartCard'
import { cn } from '@/lib/utils'
import { DOW_LONG, DOW_SHORT } from '@/lib/uir-stats/where-when'
import { TAP_MD } from '@/lib/ui/tap-target'
import { defaultEmptyText } from './empty-text'
import { BAR_TRACK } from './bar-track'

export function DowBars({ id, dow, unit, emptyText, onPickDow, onViewAll, showTable, onToggleTable }: {
  id: string
  dow: number[]
  unit: string
  emptyText?: string
  /** One weekday, as an ISO weekday (1 = Monday) — the unit `extract(isodow)` uses. */
  onPickDow?: (dow: number) => void
  onViewAll?: (id: string) => void
  showTable: boolean
  onToggleTable: (id: string) => void
}) {
  const max = Math.max(1, ...dow)
  const table = { columns: ['Day', unit], rows: DOW_SHORT.map((d, i) => [d, dow[i]] as [string, number]) }
  const top = [...dow.keys()].sort((a, b) => dow[b] - dow[a]).slice(0, 2).map((i) => DOW_SHORT[i])
  return (
    <ChartCard id={id} title="Day of week" tag="client" hint={<span>peak {top.join(' and ')}{onPickDow ? ' · tap a day for the incidents on it' : ''}</span>} table={table} showTable={showTable} onToggleTable={onToggleTable} onViewAll={onViewAll} state={dow.some(Boolean) ? 'ready' : 'empty'} emptyText={emptyText ?? defaultEmptyText(unit)}
      summary={`${top.join(' and ')} are the busiest days.`}>
      <div className="grid gap-2">
        {/* No role="img" on the row — it would swallow each bar's name and role. Each
            bar carries its own label, because the count above it is blank on a zero day
            and a bare number is not a usable name anyway. */}
        <div className="flex h-28 items-end gap-2">
          {DOW_SHORT.map((d, i) => {
            const body = (
              <>
                <span className="text-[11px] tabular-nums text-gray-600">{dow[i] || ''}</span>
                <span className={BAR_TRACK}><span className={`w-full rounded-t ${i >= 5 ? 'bg-violet-600' : 'bg-blue-600'}`} style={{ height: `${(dow[i] / max) * 100}%`, minHeight: dow[i] ? 3 : 0 }} /></span>
                <span className="text-[10px] text-gray-500">{d}</span>
              </>
            )
            const cls = 'flex h-full flex-1 flex-col items-center gap-1'
            const label = `${DOW_LONG[i]}: ${dow[i]} ${unit}`
            return onPickDow
              ? <button key={d} type="button" onClick={() => onPickDow(i + 1)} aria-label={label} title={label} className={cn(cls, TAP_MD, 'rounded hover:bg-gray-50 md:min-h-0')}>{body}</button>
              : <div key={d} className={cls} role="img" aria-label={label}>{body}</div>
          })}
        </div>
      </div>
    </ChartCard>
  )
}
