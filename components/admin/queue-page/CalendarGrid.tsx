// components/admin/queue-page/CalendarGrid.tsx
//
// Axis-agnostic calendar. Four call sites today:
//   1. Detachment calendar (rows = guards, days = X-axis)
//   2. Employee profile year heatmap (rows = months, days = X-axis)
//   3. Detachment fill-rate heatmap (rows = single placeholder, days)
//   4. Guard Movement calendar page (rows = guards; interactive props below)
//
// Caller passes `rows`, `days`, and `bars`. The grid arranges:
//   - sticky left column with row label/sublabel
//   - one cell per (row, day) — colored by any bar that covers that cell
//   - "today" column gets a vertical highlight
//
// Bars use `toneClass` directly (Tailwind bg-* class). Color logic stays
// in the consumer's config so the grid never knows about status semantics.
//
// Interactive extensions (all optional — omitting them keeps the legacy
// render byte-identical for the first three call sites):
//   - showWeekday      day headers show "Mon" above the day-of-month
//   - onDayClick       day headers become buttons
//   - onCellClick      covered cells become clickable
//   - dayBadges        per-day count chip under the header number
//   - selectedDayIso   tints the selected day's header + column

import type { CalendarTabConfig } from './types'
import { TAP_MD } from '@/lib/ui/tap-target'

type Props = CalendarTabConfig & {
  cellSize?: number              // px square; default 18
  showWeekday?: boolean
  onDayClick?: (iso: string) => void
  onCellClick?: (iso: string, rowId: string) => void
  dayBadges?: Record<string, number>
  selectedDayIso?: string
}

/** "Mon" for an ISO date — noon-UTC anchor so the DOW is tz-stable. */
function weekdayShort(iso: string): string {
  return new Date(iso + 'T12:00:00Z').toLocaleDateString('en-PH', {
    weekday: 'short', timeZone: 'Asia/Manila',
  })
}

export default function CalendarGrid({
  rowAxis: _rowAxis, rows, days, bars, todayIso, cellSize = 18,
  showWeekday = false, onDayClick, onCellClick, dayBadges, selectedDayIso,
}: Props) {
  // Index bars by rowId for O(1) cell lookup. Sort each row's bars by
  // priority (desc, default 0) so that when two bars overlap on the same
  // day the higher-priority one wins the .find() below — no silent
  // array-order dependency.
  const byRow = new Map<string, typeof bars>()
  for (const b of bars) {
    const list = byRow.get(b.rowId) ?? []
    list.push(b)
    byRow.set(b.rowId, list)
  }
  for (const list of byRow.values()) {
    list.sort((a, b) => (b.priority ?? 0) - (a.priority ?? 0))
  }

  return (
    <div className="overflow-x-auto border border-gray-200 rounded-lg bg-white">
      <table className="border-collapse">
        <thead>
          <tr>
            <th className="sticky left-0 z-10 bg-white text-left text-xs text-gray-500 px-2 py-1 min-w-[10rem] border-r border-gray-100">&nbsp;</th>
            {days.map((iso) => {
              const isToday = iso === todayIso
              const isSelected = iso === selectedDayIso
              const day = Number(iso.slice(-2))
              const badge = dayBadges?.[iso] ?? 0
              const headerInner = showWeekday ? (
                <span className="inline-flex flex-col items-center gap-0.5">
                  <span className="text-[9px] leading-3 text-gray-400">{weekdayShort(iso)}</span>
                  <span className="leading-3">{day}</span>
                  {badge > 0 ? (
                    <span className="min-w-[14px] rounded-full bg-gray-200 px-1 text-[9px] leading-[14px] text-gray-700">{badge}</span>
                  ) : (
                    <span className="h-[14px]" />
                  )}
                </span>
              ) : (
                <>{day}</>
              )
              return (
                <th
                  key={iso}
                  className={`text-[10px] font-medium text-gray-500 text-center ${showWeekday ? 'align-bottom' : ''} ${
                    isSelected ? 'bg-indigo-100' : isToday ? 'bg-blue-50' : ''
                  }`}
                  style={showWeekday ? { minWidth: cellSize } : { width: cellSize, height: cellSize }}
                >
                  {onDayClick ? (
                    <button
                      type="button"
                      onClick={() => onDayClick(iso)}
                      // tap-ok: one column of an 18px-per-day grid. 44px would make a
                      // 31-day window 2.4x wider, and a 44px hit slop over an 18px
                      // column overlaps ±13px into the neighbouring days — which are
                      // themselves targets, so it would cause mis-taps rather than
                      // prevent them. The row-label link below is the touch path.
                      className="w-full cursor-pointer rounded px-0.5 py-0.5 hover:bg-gray-100"
                      aria-label={`Show movements on ${iso}`}
                    >
                      {headerInner}
                    </button>
                  ) : (
                    headerInner
                  )}
                </th>
              )
            })}
          </tr>
        </thead>
        <tbody>
          {rows.map((row) => {
            const rowBars = byRow.get(row.id) ?? []
            return (
              <tr key={row.id}>
                <td className="sticky left-0 z-10 bg-white px-2 py-1 text-xs text-gray-700 border-r border-gray-100">
                  {row.href ? (
                    // The whole <tr> grows with this, so the 18px bar cells become
                    // 18x44 on a phone too — the bars stay aligned with their label
                    // because they share the row.
                    <a href={row.href} className={`flex flex-col justify-center hover:underline ${TAP_MD}`}>
                      <div className="font-medium truncate">{row.label}</div>
                      {row.sublabel && <div className="text-[10px] text-gray-500 truncate">{row.sublabel}</div>}
                    </a>
                  ) : (
                    <>
                      <div className="font-medium truncate">{row.label}</div>
                      {row.sublabel && <div className="text-[10px] text-gray-500 truncate">{row.sublabel}</div>}
                    </>
                  )}
                </td>
                {days.map((iso) => {
                  const hit = rowBars.find((b) => iso >= b.startIso && iso <= b.endIso)
                  const isToday = iso === todayIso
                  const isSelected = iso === selectedDayIso
                  const clickable = !!hit && !!onCellClick
                  return (
                    <td
                      key={iso}
                      // tap-ok: same answer as the day header above, and for the
                      // stronger version of the same reason — this is one cell of an
                      // 18x18 grid whose neighbours on ALL FOUR sides are themselves
                      // targets, so a 44px box (or a 44px hit slop) would overlap
                      // ±13px into four other days and cause mis-taps rather than
                      // prevent them. The row does grow: `row.href` puts TAP_MD on the
                      // row-label <a>, which takes the whole <tr> to 44px, so these
                      // cells are 18x44 on a phone already. The touch path to a
                      // specific bar is the day-header button (which filters to that
                      // day) plus the row label; the cell click is a desktop
                      // pointer shortcut on top of those.
                      title={hit ? (hit.tooltip ?? `${hit.label} · ${iso}`) : undefined}
                      onClick={clickable ? () => onCellClick(iso, row.id) : undefined}
                      className={`border border-gray-100 ${
                        hit?.toneClass ?? (isSelected ? 'bg-indigo-50' : 'bg-white')
                      } ${isToday ? 'ring-1 ring-blue-300' : ''} ${clickable ? 'cursor-pointer' : ''}`}
                      style={{ width: cellSize, height: cellSize }}
                    />
                  )
                })}
              </tr>
            )
          })}
        </tbody>
      </table>
    </div>
  )
}
