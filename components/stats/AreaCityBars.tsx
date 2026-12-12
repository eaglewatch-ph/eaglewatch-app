// Shared generic block (plan Task 11b Step 1 / amendments D13): takes plain
// { area, city, n, open } rows, not a UirStatsResult — importable by CI today
// and by UIR PR3 later. Keep it free of any lib/ci-stats/* import.
'use client'
import { useState } from 'react'
import { ChartCard } from './ChartCard'
import { ToggleGroup, ToggleGroupItem } from '@/components/ui/toggle-group'
import { TAP_MD } from '@/lib/ui/tap-target'
import { defaultEmptyText } from './empty-text'

type Row = { area: string; city: string; n: number; open?: number }

/** Cities listed inline under an area before the rest are summarised as "+N more". */
const CITIES_SHOWN = 6

/**
 * What the row for an incident with NO city carries. The RPC groups on
 * `coalesce(city, '—')` (ci_stats, 20260911170000 l.457), so the bucket arrives with a
 * placeholder rather than a null — and a placeholder is not something a drill can filter
 * on. Measured against the RPC on 2026-09-15: the "—" bar reported 3 incidents and the
 * drill behind it opened ZERO, because `city = '—'` matches no row. The same drawer
 * feeds the CSV export, so the download was empty too.
 *
 * The three sibling cards on this page already refuse the control for exactly this row —
 * RegionPcBars filters to `rows.filter((r) => r.pc)`, SitesCard and EvidenceBySite both
 * gate on `detachment_id` — and their unknown rows measured clean. This is that same
 * rule, written for the one shape whose unknown bucket is a string rather than a null.
 */
const NO_CITY = '—'
const pickable = (city: string) => Boolean(city) && city !== NO_CITY

export function AreaCityBars({ id, rows, mapHref, unit, emptyText, onPickCity, onViewAll, showTable, onToggleTable }: { id: string; rows: Row[]; mapHref?: string; unit: string; emptyText?: string; onPickCity?: (city: string) => void; onViewAll?: (id: string) => void; showTable: boolean; onToggleTable: (id: string) => void }) {
  const [mode, setMode] = useState<'bars' | 'treemap'>('bars')
  const areas = Array.from(new Set(rows.map((r) => r.area)))
  const byArea = areas
    .map((a) => ({
      area: a,
      n: rows.filter((r) => r.area === a).reduce((s, r) => s + r.n, 0),
      open: rows.filter((r) => r.area === a).reduce((s, r) => s + (r.open ?? 0), 0),
      cities: rows.filter((r) => r.area === a).sort((x, y) => y.n - x.n),
    }))
    .sort((x, y) => y.n - x.n)
  const max = Math.max(1, ...byArea.map((a) => a.n))
  const total = rows.reduce((s, r) => s + r.n, 0) || 1
  const table = { columns: ['Area', 'City', unit, 'Open'], rows: rows.map((r) => [r.area, r.city, r.n, r.open ?? 0]) }
  return (
    <ChartCard id={id} title="By area and city" tag="client" hint={<span>the open share is the amber tail of each bar</span>} table={table} showTable={showTable} onToggleTable={onToggleTable} onViewAll={onViewAll} state={rows.length ? 'ready' : 'empty'} emptyText={emptyText ?? defaultEmptyText(unit)}
      actions={<>
        <ToggleGroup type="single" value={mode} onValueChange={(v) => v && setMode(v as 'bars' | 'treemap')} aria-label="Layout">
          <ToggleGroupItem value="bars" className={TAP_MD}>Bars</ToggleGroupItem>
          <ToggleGroupItem value="treemap" className={TAP_MD}>Treemap</ToggleGroupItem>
        </ToggleGroup>
        {mapHref && <a href={mapHref} className={`${TAP_MD} inline-flex items-center text-xs font-medium text-blue-700 hover:underline`}>Map ↗</a>}
      </>}
      summary={`${byArea[0]?.area ?? 'No area'} has the most ${unit} (${byArea[0]?.n ?? 0}).`}>
      {mode === 'bars' ? (
        // No role="img" here. It would present the whole list as one atomic image and
        // swallow each city button's name and role. The area name and total are already
        // visible text in the row, and each city button already reads its name and count
        // as visible text, so nothing needs a new aria-label.
        <div className="grid gap-3">
          {byArea.map((a) => (
            <div key={a.area} className="grid gap-1">
              <div className="grid grid-cols-[80px_1fr_48px] items-center gap-2 text-[13px] font-semibold">
                <span>{a.area}</span>
                <span className="flex h-5 overflow-hidden rounded bg-gray-100">
                  <span className="block h-full bg-blue-600" style={{ width: `${((a.n - a.open) / max) * 100}%` }} />
                  <span className="block h-full bg-amber-500" style={{ width: `${(a.open / max) * 100}%` }} />
                </span>
                <span className="text-right tabular-nums">{a.n}</span>
              </div>
              <div className="ml-[88px] flex flex-wrap gap-x-3 gap-y-0.5 text-xs text-gray-600">
                {a.cities.slice(0, CITIES_SHOWN).map((c) => (
                  pickable(c.city)
                    ? <button key={c.city} type="button" onClick={() => onPickCity?.(c.city)} className={`${TAP_MD} hover:underline`}>{c.city} <b>{c.n}</b></button>
                    : <span key={c.city} className={`${TAP_MD} inline-flex items-center`}>{c.city} <b>&nbsp;{c.n}</b></span>
                ))}
                {/* Cities past the sixth were dropped with nothing on screen saying so,
                    so an area with twelve cities looked like an area with six. */}
                {a.cities.length > CITIES_SHOWN && <span className="self-center text-gray-500">+{a.cities.length - CITIES_SHOWN} more</span>}
              </div>
            </div>
          ))}
        </div>
      ) : (
        // No role="img" here. It would present the whole treemap as one atomic image and
        // swallow every tile button's name and role. Each tile's only visible text is the
        // city name, with the count hidden in `title` (not an accessible name), so each
        // tile now carries its own aria-label with city, area and count.
        <div className="flex h-56 flex-wrap content-start gap-0.5">
          {[...rows].sort((x, y) => y.n - x.n).map((r) => {
            const Tile = pickable(r.city) ? 'button' : 'div'
            return (
            <Tile key={`${r.area}-${r.city}`} {...(pickable(r.city) ? { type: 'button' as const, onClick: () => onPickCity?.(r.city) } : {})} title={`${r.city} (${r.area}): ${r.n}`}
              aria-label={`${r.city}, ${r.area}: ${r.n}`}
              className={`${TAP_MD} flex items-center justify-center overflow-hidden rounded bg-blue-600 p-1 text-[11px] font-medium text-white${pickable(r.city) ? ' hover:bg-blue-700' : ''}`}
              style={{ flexBasis: `${Math.max(6, (r.n / total) * 100)}%`, flexGrow: r.n, height: `${Math.max(28, (r.n / total) * 220)}px` }}>
              {/* The count was in the `title` only, which no touch device shows and no screen
                  reader treats as a name — so on a phone the tiles carried no numbers at
                  all and the area encoding had to be eyeballed. */}
              <span className="truncate">{r.city} <span className="font-normal opacity-80">{r.n}</span></span>
            </Tile>
            )
          })}
        </div>
      )}
    </ChartCard>
  )
}
