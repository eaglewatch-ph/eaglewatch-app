// One month grid (7 columns, Mon..Sun) for the missed-UIR-days calendars: the guard history page (one guard) and the "Guards with no UIR"
// modal (the team). No 'use client' on purpose and no hooks: a server page passes `hrefFor` (called during ITS render, so no function crosses
// the RSC boundary); the client modal passes `onPick`. Never pass either from a server component into a client component.
import Link from 'next/link'
import { calendarLayout, DOW_SHORT } from '@/lib/uir-stats/where-when'
import { KIND_BADGE_CLASSES } from '@/lib/deviations/labels'
import { dayMonthYmd } from '@/lib/datetime/day-month-pht'
import { TAP_MD } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'
import type { NoUirDayRow } from '@/lib/uir/queue-filters'

export type MissedDayCell = NoUirDayRow & {
  /** true = a day read only through a coverage window: still opens, but dimmed and labelled view-only. */
  coveredOnly?: boolean
}

/** A day drawn without a missed-UIR verdict (never a control): a filed day off, or a plain count or dash. */
export type DayMark = { text: string; label: string; tone: 'off' | 'plain' }

type Props = {
  /** First and last day drawn (inclusive); the grid pads each end out to whole weeks. */
  from: string
  to: string
  /** The last day whose duty has closed: later days are blank (not counted yet), whatever the data says. */
  lastCountable: string
  /** Days that had duty, by YYYY-MM-DD. A day with no entry is blank. */
  days: ReadonlyMap<string, MissedDayCell>
  /** guard: one guard's ✓ / 1 / 0 per day. team: the none and one counts per day. */
  mode: 'guard' | 'team'
  hrefFor?: (day: string) => string
  onPick?: (day: string) => void
  selected?: string | null
  /** Marked days win over `days`. */
  marks?: ReadonlyMap<string, DayMark>
}

const MONTH_NAMES = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']
const monthLabel = (day: string) => `${MONTH_NAMES[Number(day.slice(5, 7)) - 1]} ${day.slice(0, 4)}`

const CELL_CLASS = 'flex min-h-11 w-full flex-col items-center justify-center rounded border text-xs font-semibold leading-tight'

/** The visible text and the spoken label of one counted cell. */
function describe(day: string, cell: MissedDayCell, mode: 'guard' | 'team'): { text: string; label: string; short: boolean } {
  const d = dayMonthYmd(day) ?? day
  const short = cell.zero_guards + cell.one_guards
  if (mode === 'guard') {
    if (cell.zero_guards > 0) return { text: '0', label: `${d}: no UIR`, short: true }
    if (cell.one_guards > 0) return { text: '1', label: `${d}: 1 UIR`, short: true }
    return { text: '✓', label: `${d}: 2+ UIRs`, short: false }
  }
  if (short === 0) return { text: '✓', label: `${d}: no guards short`, short: false }
  return {
    text: `${cell.zero_guards}·${cell.one_guards}`,
    label: `${d}: ${short} guard${short === 1 ? '' : 's'} short (${cell.zero_guards} none, ${cell.one_guards} one)`,
    short: true,
  }
}

export default function MissedDaysMonthGrid({ from, to, lastCountable, days, mode, hrefFor, onPick, selected = null, marks }: Props) {
  const { weeks, monthStarts } = calendarLayout(from, to)
  return (
    <div className="w-full max-w-md">
      <div className="grid grid-cols-7 gap-1 text-center text-[10px] font-medium text-gray-500" aria-hidden="true">
        {DOW_SHORT.map((d) => <span key={d}>{d}</span>)}
      </div>
      <div className="mt-1 space-y-1">
        {weeks.map((w, wi) => {
          const startDays = monthStarts.some((m) => m.week === wi) ? w.days.filter((d): d is string => !!d && (d === from || d.endsWith('-01'))) : []
          return (
            <div key={w.start} className="space-y-1">
              {startDays.length > 0 && <p className="flex gap-3 text-xs font-semibold text-gray-700">{startDays.map((d) => <span key={d}>{monthLabel(d)}</span>)}</p>}
              <div className="grid grid-cols-7 gap-1">
                {w.days.map((day, ci) => {
                  if (!day) return <span key={`${w.start}-${ci}`} aria-hidden="true" />
                  const cell = day <= lastCountable ? days.get(day) : undefined
                  const dom = String(Number(day.slice(8, 10)))
                  const inner = (text: string) => (<><span className="text-[9px] font-normal opacity-70">{dom}</span><span>{text}</span></>)
                  const mark = marks?.get(day)
                  if (mark) {
                    const tone = mark.tone === 'off' ? 'bg-info-bg text-info-fg border-transparent' : 'bg-muted text-muted-foreground border-border'
                    return <span key={day} aria-label={mark.label} className={cn(CELL_CLASS, tone)}>{inner(mark.text)}</span>
                  }
                  if (!cell) {
                    // No duty, or not counted yet: a blank square, not announced and never a control.
                    return <span key={day} className="flex min-h-9 items-center justify-center rounded text-[10px] text-gray-300" aria-hidden="true">{dom}</span>
                  }
                  const described = describe(day, cell, mode)
                  const { text, short } = described
                  const covered = cell.coveredOnly === true
                  const label = covered ? `${described.label} (Covered site: view only)` : described.label
                  const title = covered ? 'Covered site: view only' : undefined
                  const look = cn(
                    CELL_CLASS,
                    short ? KIND_BADGE_CLASSES.lacking : 'bg-emerald-50 text-emerald-700 border-emerald-200',
                    selected === day && 'ring-2 ring-blue-500',
                    covered && 'opacity-80',
                  )
                  if (hrefFor) {
                    return <Link key={day} href={hrefFor(day)} aria-label={label} title={title} className={cn(look, TAP_MD, 'hover:brightness-95 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500')}>{inner(text)}</Link>
                  }
                  if (onPick) {
                    return (
                      <button key={day} type="button" aria-label={label} title={title} aria-pressed={selected === day} onClick={() => onPick(day)}
                        className={cn(look, TAP_MD, 'hover:brightness-95 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500')}>
                        {inner(text)}
                      </button>
                    )
                  }
                  return <span key={day} aria-label={label} title={title} className={look}>{inner(text)}</span>
                })}
              </div>
            </div>
          )
        })}
      </div>
    </div>
  )
}
