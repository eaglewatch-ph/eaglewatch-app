// Shared generic block (plan Task 11b Step 2 / amendments D13). Deliberately
// named the same as components/uir-stats/CalendarHeatmap.tsx, which takes
// `{ result: UirStatsResult }` — different directory, different layer, import
// by full path. `calendarLayout`/`DOW_SHORT` are the fully-generic helpers
// amendments D13/Ruling 2 name as importable as-is (no widening needed).
import { Fragment } from 'react'
import { ChartCard } from './ChartCard'
import { TAP_MD } from '@/lib/ui/tap-target'
import { bucketLabel } from '@/lib/uir-stats/series'
import { calendarLayout, DOW_SHORT } from '@/lib/uir-stats/where-when'
import { defaultEmptyText } from './empty-text'

/** Weeks × Mon–Sun grid over [from, to]; numeric legend (spec §7 row 8). */
export function CalendarHeatmap({ id, from, to, days, unit, emptyText, onPickDay, onViewAll, showTable, onToggleTable }: { id: string; from: string; to: string; days: { day: string; n: number }[]; unit: string; emptyText?: string; onPickDay?: (day: string) => void; onViewAll?: (id: string) => void; showTable: boolean; onToggleTable: (id: string) => void }) {
  const byDay = new Map(days.map((d) => [d.day, d.n]))
  const max = Math.max(1, ...days.map((d) => d.n))
  const { weeks } = calendarLayout(from, to)
  const table = { columns: ['Day', unit], rows: days.map((d) => [d.day, d.n]) }
  const shade = (n: number) => `rgba(37,99,235,${n ? 0.15 + 0.6 * (n / max) : 0.04})`
  const busiest = [...days].sort((a, b) => b.n - a.n)[0]
  return (
    <ChartCard id={id} title="Calendar" tag="client" hint={<span>darker = more</span>} table={table} showTable={showTable} onToggleTable={onToggleTable} onViewAll={onViewAll} state={days.length ? 'ready' : 'empty'} emptyText={emptyText ?? defaultEmptyText(unit)} summary={`Busiest day ${busiest?.day ?? '—'}.`}>
      <div className="overflow-x-auto">
        {/* No role="img" here. It would present the whole grid as one atomic image and
            swallow every day button's name and role. The day count alone (`{n || ''}`)
            is not a usable name — it is blank on a zero day — so each button now carries
            its own aria-label with the full date and the count. */}
        <div className="grid grid-cols-[32px_repeat(7,minmax(28px,1fr))] gap-0.5 text-[10px] text-gray-500">
          <span />{DOW_SHORT.map((d) => <span key={d} className="text-center">{d}</span>)}
          {weeks.map((w) => (
            <Fragment key={w.start}>
              <span className="self-center pr-1 text-right">{w.start.slice(5)}</span>
              {w.days.map((d, di) => {
                if (!d) return <span key={`${w.start}-${di}`} />
                const n = byDay.get(d) ?? 0
                return (
                  <button key={d} type="button" onClick={() => onPickDay?.(d)} title={`${d}: ${n}`}
                    aria-label={`${bucketLabel(d, 'day')}: ${n} ${unit}`}
                    className={`${TAP_MD} md:h-7 rounded text-[10px] tabular-nums text-gray-800`} style={{ background: shade(n) }}>{n || ''}</button>
                )
              })}
            </Fragment>
          ))}
        </div>
        <div className="mt-2 flex items-center gap-2 text-[11px] text-gray-500">0<span className="inline-block h-3 w-16 rounded" style={{ background: 'linear-gradient(to right, rgba(37,99,235,.04), rgba(37,99,235,.75))' }} />{max}</div>
      </div>
    </ChartCard>
  )
}
