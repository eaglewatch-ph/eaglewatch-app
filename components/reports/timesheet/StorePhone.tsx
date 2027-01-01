// One store on a phone, without sideways scrolling: per guard the total and only the days that need something, with all days on request.
import { useState } from 'react'
import { PhtDate } from '@/components/datetime/PhtDate'
import { Button } from '@/components/ui/button'
import { formatShortDatePHT } from '@/lib/datetime/pht'
import type { FullView, StoreView, ViewDay, ViewLine } from '@/lib/timesheet/view'
import { TAP_ALWAYS } from '@/lib/ui/tap-target'
import { DayRow } from './DayCell'
import { shiftFigure } from './shift-figure'
import type { OpenCell } from './StoreGrid'
import { SHIFT_WORDS, shiftWaitWords } from './ToSettle'

const NEEDS = new Set<ViewDay['mark']>(['missing', 'half', 'round', 'decide', 'waiting', 'look_again'])
const needs = (day: ViewDay) => NEEDS.has(day.mark) || (day.mark === 'count' && !!day.uncounted)
const GROUP_WORDS = { DS: 'Day', NS: 'Night', reliever: 'Reliever' } as const

function Guard({ line, view, onOpen }: { line: ViewLine; view: StoreView; onOpen: OpenCell }) {
  const [all, setAll] = useState(false)
  const name = view.names[line.guardId] ?? 'Name not on file'
  const days = line.days
    .map((day, i) => ({ day, date: view.dates[i] }))
    .filter(({ day }) => (all ? day.mark !== 'blank' : needs(day)))
  return (
    <li className="space-y-2 py-3">
      <p className="flex flex-wrap items-baseline justify-between gap-2 break-words">
        <span className="min-w-0 font-semibold">
          {name} <span className="font-normal text-muted-foreground">({GROUP_WORDS[line.group]}{line.own ? ', your own hours' : ''})</span>
        </span>
        <span className="font-semibold">{line.total} hours</span>
      </p>
      {line.unclear && <p className="text-xs text-muted-foreground">The app is not sure this guard is here</p>}
      {days.length > 0 && (
        <ul className="space-y-2">
          {days.map(({ day, date }) => (
            <li key={date}>
              <DayRow
                label={formatShortDatePHT(date)}
                name={`${name}, ${formatShortDatePHT(date)}`}
                day={day}
                onOpen={(anchor) => onOpen(line.guardId, date, anchor)}
              />
            </li>
          ))}
        </ul>
      )}
      <Button type="button" variant="link" className={`${TAP_ALWAYS} px-0 text-link`} aria-expanded={all} onClick={() => setAll(!all)}>
        {all ? 'Show only days that need something' : 'Show all days'}
      </Button>
    </li>
  )
}

/** The dates a shift is short, over or waiting. */
function Shifts({ view }: { view: FullView }) {
  const rows = view.shifts
    .map((s) => ({ s, figure: shiftFigure(view, s) }))
    .filter(({ figure }) => figure.flag || figure.waits.length)
  if (!rows.length) return null
  return (
    <section className="space-y-1">
      <h4 className="text-sm font-semibold">Day and night against the order</h4>
      <ul className="divide-y">
        {rows.map(({ s, figure }) => (
          <li key={`${s.date}|${s.shift}`} className="flex flex-wrap gap-x-2 py-2">
            <PhtDate ymd={s.date} />
            <span>{SHIFT_WORDS[s.shift]}:</span>
            <span className="font-semibold">{[figure.flag, shiftWaitWords(figure.waits)].filter(Boolean).join(', ')}</span>
          </li>
        ))}
      </ul>
    </section>
  )
}

export default function StorePhone({ view, onOpen }: { view: StoreView; onOpen: OpenCell }) {
  return (
    <div className="space-y-3 text-sm">
      {view.lines.length > 0 && (
        <ul className="divide-y border-t">
          {view.lines.map((line) => <Guard key={line.guardId} line={line} view={view} onOpen={onOpen} />)}
        </ul>
      )}
      {view.level !== 'cover' && <Shifts view={view} />}
    </div>
  )
}
