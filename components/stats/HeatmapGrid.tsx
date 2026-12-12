// Shared generic block (plan Task 11b Step 2 / amendments D13) — the six-band
// default with the 7×24 grid as a toggle. Deliberately named the same as
// components/uir-stats/HeatmapGrid.tsx (which takes `{ result: UirStatsResult }`)
// — different directory, different layer. `hourWindow`/`DOW_SHORT` are the
// fully-generic where-when.ts helpers (Ruling 2) — used here instead of a
// second hand-written band-label array, so the band strings can't drift from
// the ones UIR's own time-of-day cards compute.
'use client'
import { Fragment, useState } from 'react'
import { ChartCard } from './ChartCard'
import { ToggleGroup, ToggleGroupItem } from '@/components/ui/toggle-group'
import { TAP_MD } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'
import { DOW_LONG, DOW_SHORT, heatmapGrid, hourWindow } from '@/lib/uir-stats/where-when'
import { defaultEmptyText } from './empty-text'
import { BAR_TRACK } from './bar-track'

const BANDS = Array.from({ length: 6 }, (_, i) => hourWindow(i * 4, (i + 1) * 4))
/** The four stops of the cell shading, used by both the cells and the legend so the
 *  key cannot drift from the picture it explains. */
const LEGEND_STOPS = [0.08, 0.3, 0.55, 0.85]

export function HeatmapGrid({ id, bands, hourDow, unit, emptyText, onPickCell, onViewAll, showTable, onToggleTable }: {
  id: string
  bands: number[]
  hourDow: { dow: number; hour: number; n: number }[]
  unit: string
  emptyText?: string
  /** One cell of the 7×24 grid: ISO weekday (1 = Monday) and hour. */
  onPickCell?: (dow: number, hour: number) => void
  onViewAll?: (id: string) => void
  showTable: boolean
  onToggleTable: (id: string) => void
}) {
  const [mode, setMode] = useState<'bands' | 'grid'>('bands')
  const { grid, max: gridMax } = heatmapGrid(hourDow)
  const gmax = Math.max(1, gridMax)
  const bmax = Math.max(1, ...bands)
  const peak = bands.indexOf(Math.max(...bands))
  const table = mode === 'bands'
    ? { columns: ['Hours', unit], rows: BANDS.map((b, i) => [b, bands[i]]) }
    : { columns: ['Day', ...Array.from({ length: 24 }, (_, h) => String(h))], rows: grid.map((r, i) => [DOW_SHORT[i], ...r]) }
  const shade = (n: number) => `rgba(37,99,235,${n ? 0.15 + 0.6 * (n / gmax) : 0.04})`
  return (
    <ChartCard id={id} title="Time of day" tag="client" hint={<span>peak {BANDS[peak]}{onPickCell ? ' · tap a cell for the incidents in it' : ''}</span>} table={table} showTable={showTable} onToggleTable={onToggleTable} onViewAll={onViewAll} state={bands.some(Boolean) ? 'ready' : 'empty'} emptyText={emptyText ?? defaultEmptyText(unit)}
      actions={<ToggleGroup type="single" value={mode} onValueChange={(v) => v && setMode(v as 'bands' | 'grid')} aria-label="Layout">
        <ToggleGroupItem value="bands" className={TAP_MD}>Four-hour bands</ToggleGroupItem>
        <ToggleGroupItem value="grid" className={TAP_MD}>7 × 24</ToggleGroupItem>
      </ToggleGroup>}
      summary={`Most ${unit} happen ${BANDS[peak]}.`}>
      {mode === 'bands' ? (
        // No role="img" on the track: it would present the whole row as one atomic
        // image and swallow every bar's name and role. Each bar carries its own
        // label instead — the count alone is not a usable name, it is blank on a
        // zero band. Same ruling components/ci-stats/LagCard.tsx documents.
        <div className="flex h-32 items-end gap-2">
          {BANDS.map((b, i) => {
            const body = (
              <>
                <span className="text-[11px] tabular-nums text-gray-600">{bands[i] || ''}</span>
                <span className={BAR_TRACK}><span className="w-full rounded-t bg-blue-600" style={{ height: `${(bands[i] / bmax) * 100}%`, minHeight: bands[i] ? 3 : 0 }} /></span>
                <span className="text-[10px] text-gray-500">{b}</span>
              </>
            )
            // Not a control: a band is four hours and `hour` holds one, so there is
            // nothing honest for a click to select. Switch to 7 x 24 to drill.
            return <div key={b} className="flex h-full flex-1 flex-col items-center gap-1" title={`${b}: ${bands[i]}`} role="img" aria-label={`${b}: ${bands[i]} ${unit}`}>{body}</div>
          })}
        </div>
      ) : (
        <div className="grid gap-2">
          <div className="overflow-x-auto">
            <div className="grid grid-cols-[36px_repeat(24,minmax(16px,1fr))] gap-px text-[9px] text-gray-500">
              <span />{Array.from({ length: 24 }, (_, h) => <span key={h} className="text-center">{h % 3 === 0 ? h : ''}</span>)}
              {grid.map((row, d) => (
                <Fragment key={DOW_SHORT[d]}>
                  <span className="self-center">{DOW_SHORT[d]}</span>
                  {row.map((n, h) => {
                    // The full reading goes on the cell, because there is no text
                    // inside it to read: an unlabelled 4px square is announced as
                    // nothing at all. Matches components/uir-stats/HeatmapGrid.tsx,
                    // whose cells have been buttons with full labels since it shipped.
                    const label = `${DOW_LONG[d]} ${hourWindow(h, h + 1)}: ${n} ${unit}`
                    const title = `${DOW_SHORT[d]} ${h}:00 — ${n}`
                    return onPickCell
                      ? <button key={`${d}-${h}`} type="button" onClick={() => onPickCell(d + 1, h)} aria-label={label} title={title}
                          className={cn(TAP_MD, 'block h-4 w-full rounded-sm md:h-4 md:min-h-0')} style={{ background: shade(n) }} />
                      : <span key={`${d}-${h}`} title={title} role="img" aria-label={label} className="h-4 rounded-sm" style={{ background: shade(n) }} />
                  })}
                </Fragment>
              ))}
            </div>
          </div>
          {/* The shading carries the whole message of this view and had no key at all.
              Built from the same `shade()` the cells use, so it cannot drift. */}
          <div className="flex items-center gap-1 text-[11px] text-gray-500">
            fewer{LEGEND_STOPS.map((t) => <i key={t} aria-hidden="true" className="inline-block h-2.5 w-4 rounded-sm" style={{ background: shade(t * gmax) }} />)}more
            <span className="ml-1">· darkest = {gmax} in an hour</span>
          </div>
        </div>
      )}
    </ChartCard>
  )
}
