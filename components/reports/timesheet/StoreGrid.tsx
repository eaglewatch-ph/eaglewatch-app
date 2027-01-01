// One store on a laptop: a line per guard, a column per day, two rows against the order. Names and dates stay in view while it scrolls in
// its own box. The grid is one Tab stop; the arrow keys move inside it and Enter opens the day.
import { useState, type KeyboardEvent } from 'react'
import { Clock } from 'lucide-react'
import { formatShortDatePHT } from '@/lib/datetime/pht'
import type { ShiftState } from '@/lib/timesheet/store-state'
import type { FullView, StoreView, ViewLine } from '@/lib/timesheet/view'
import { TAP_ICON_ALWAYS } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'
import { DayMark, dayLook } from './DayCell'
import { orderWords, shiftFigure } from './shift-figure'
import { SHIFT_WORDS, shiftWaitWords } from './ToSettle'

export type OpenCell = (guardId: string, date: string, anchor: HTMLElement) => void

const GROUPS = [['DS', 'Day'], ['NS', 'Night'], ['reliever', 'Reliever']] as const
const MOVES: Record<string, [number, number]> = { ArrowUp: [-1, 0], ArrowDown: [1, 0], ArrowLeft: [0, -1], ArrowRight: [0, 1] }
const NAME_CELL = 'sticky left-0 z-10 min-w-36 max-w-52 border-b border-r bg-card px-2 py-1 text-left align-middle break-words'
const HEAD_CELL = 'sticky top-0 z-20 border-b bg-card px-1 py-1 text-xs font-medium'
const CELL = 'border-b px-0.5 py-0.5 text-center'

function ShiftRow({ view, shift }: { view: FullView; shift: ShiftState['shift'] }) {
  if (!view.shifts.some((s) => s.shift === shift)) return null
  return (
    <tr>
      <th scope="row" className={NAME_CELL}>{shift === 'DS' ? 'Day' : 'Night'} hours</th>
      {view.dates.map((date) => {
        const s = view.shifts.find((x) => x.date === date && x.shift === shift)
        const figure = s ? shiftFigure(view, s) : null
        const waits = figure && shiftWaitWords(figure.waits)
        return (
          <td key={date} role="gridcell" className={cn(CELL, 'text-xs')}>
            {figure?.hours != null && <span className="block">{figure.hours}</span>}
            {figure?.flag && <span className="block font-semibold">{figure.flag}</span>}
            {waits && (
              <span className="block">
                <Clock aria-hidden="true" className="mx-auto size-3" />
                <span className="sr-only">{SHIFT_WORDS[shift]} {waits}</span>
              </span>
            )}
          </td>
        )
      })}
      <td role="gridcell" className={CELL} />
    </tr>
  )
}

export default function StoreGrid({ view, storeName, onOpen }: { view: StoreView; storeName: string; onOpen: OpenCell }) {
  const groups = GROUPS.map(([group, label]) => ({ label, lines: view.lines.filter((l) => l.group === group) }))
    .filter((g) => g.lines.length)
  const rows = groups.flatMap((g) => g.lines)
  const [active, setActive] = useState<[number, number]>([0, 0])
  // A reload can shorten the list under the cursor.
  const row = Math.max(0, Math.min(active[0], rows.length - 1))
  const col = Math.min(active[1], view.dates.length - 1)

  const move = (e: KeyboardEvent<HTMLTableElement>) => {
    const step = MOVES[e.key]
    if (!step || !(e.target as HTMLElement).dataset.cell) return
    e.preventDefault()
    const r = Math.max(0, Math.min(rows.length - 1, row + step[0]))
    const c = Math.max(0, Math.min(view.dates.length - 1, col + step[1]))
    e.currentTarget.querySelector<HTMLElement>(`[data-cell="${r}-${c}"]`)?.focus()
  }

  const orders = view.level === 'cover'
    ? []
    : (['DS', 'NS'] as const).flatMap((s) => {
        const words = orderWords(view, s)
        return words ? [`${SHIFT_WORDS[s]}: ${words}`] : []
      })

  const lineRow = (line: ViewLine) => {
    const r = rows.indexOf(line)
    const name = view.names[line.guardId] ?? 'Name not on file'
    return (
      <tr key={line.guardId}>
        <th scope="row" className={NAME_CELL}>
          <span className="font-medium">{name}</span>
          {line.own && <span className="block text-xs font-normal text-muted-foreground">Your own hours</span>}
          {line.unclear && <span className="block text-xs font-normal text-muted-foreground">The app is not sure this guard is here</span>}
        </th>
        {line.days.map((day, c) => (
          <td key={view.dates[c]} role="gridcell" className={CELL}>
            <button
              type="button"
              data-cell={`${r}-${c}`}
              tabIndex={r === row && c === col ? 0 : -1}
              aria-disabled={day.mark === 'blank' || undefined}
              aria-label={`${name}, ${formatShortDatePHT(view.dates[c])}: ${dayLook(day).words}`}
              className={cn(TAP_ICON_ALWAYS, 'w-full rounded-md px-1 text-xs', day.mark !== 'blank' && 'hover:bg-muted')}
              onFocus={() => setActive([r, c])}
              onClick={(e) => day.mark !== 'blank' && onOpen(line.guardId, view.dates[c], e.currentTarget)}
            >
              <DayMark day={day} />
            </button>
          </td>
        ))}
        <td role="gridcell" className={cn(CELL, 'px-2 font-semibold')}>{line.total}</td>
      </tr>
    )
  }

  return (
    <div className="space-y-2">
      {orders.length > 0 && <p className="text-xs text-muted-foreground">Ordered per date. {orders.join('. ')}.</p>}
      {/* The scroll padding keeps a day reached by the arrow keys clear of the sticky names and dates. */}
      <div className="max-h-[70dvh] scroll-pl-52 scroll-pt-11 overflow-auto rounded-md border">
        {/* With no guard there is no day to press: the grid itself takes the Tab stop, so the arrow keys can still scroll it. */}
        <table role="grid" tabIndex={rows.length ? undefined : 0} aria-label={`Days at ${storeName}`} className="w-full border-separate border-spacing-0 text-sm" onKeyDown={move}>
          <thead>
            <tr>
              <th scope="col" className={cn(HEAD_CELL, 'left-0 z-30 border-r text-left')}>Guard</th>
              {view.dates.map((date) => <th key={date} scope="col" className={HEAD_CELL}>{formatShortDatePHT(date)}</th>)}
              <th scope="col" className={HEAD_CELL}>Total</th>
            </tr>
          </thead>
          {groups.map((g) => (
            <tbody key={g.label}>
              <tr>
                <th scope="rowgroup" colSpan={view.dates.length + 2} className="border-b bg-muted py-1 text-left text-xs font-semibold">
                  <span className="sticky left-0 px-2">{g.label}</span>
                </th>
              </tr>
              {g.lines.map(lineRow)}
            </tbody>
          ))}
          {view.level !== 'cover' && (
            <tfoot>
              <ShiftRow view={view} shift="DS" />
              <ShiftRow view={view} shift="NS" />
            </tfoot>
          )}
        </table>
      </div>
    </div>
  )
}
