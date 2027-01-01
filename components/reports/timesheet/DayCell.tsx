// What one day shows: the short text, its marks, and the same in words. A mark never rests on colour alone, and the words name it for a
// screen reader. Types only from the server side of lib/timesheet.
import { Clock, Pencil, TriangleAlert, type LucideIcon } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { TAP_ALWAYS } from '@/lib/ui/tap-target'
import type { ViewDay } from '@/lib/timesheet/view'
import { cn } from '@/lib/utils'

type Value = { kind: 'worked' | 'day_off' | 'absent' | 'leave' | 'other_store'; hours: number | null }

export const OFF_WORDS = { day_off: 'Day off', absent: 'Absent', leave: 'On leave' } as const
const DECIDE_WORDS = {
  under: 'Fewer hours than ordered',
  over: 'More hours than ordered',
  short_clock: 'The clock times are shorter than the hours on record',
  order_unknown: 'The order for this shift is not known',
  no_shift: 'The record has no shift',
  no_hours: 'The record has no hours',
  two_stores: 'On record at two stores',
} as const

/** A saved or recorded value, short and in words. */
export function valueWords(value: Value): { text: string; words: string } {
  if (value.kind === 'worked') return { text: String(value.hours), words: `${value.hours} hours` }
  if (value.kind === 'other_store') return { text: 'other store', words: 'on record at another store' }
  return { text: 'x', words: OFF_WORDS[value.kind].toLowerCase() }
}

export function dayLook(day: ViewDay): { text: string; icons: LucideIcon[]; words: string } {
  switch (day.mark) {
    case 'blank': return { text: '', icons: [], words: 'Not on the list this day' }
    case 'coming': return { text: '', icons: [], words: 'Not over yet' }
    case 'missing': return { text: '?', icons: [], words: 'Nothing on record' }
    case 'elsewhere': return { text: 'other store', icons: [], words: 'On record at another store' }
    case 'count': {
      const hand = day.by === 'hand'
      return {
        text: String(day.hours),
        icons: [...(day.uncounted ? [TriangleAlert] : []), ...(hand ? [Pencil] : [])],
        words:
          `${day.hours} hours${hand ? ', set by hand' : ''}` +
          (day.uncounted ? '. Not counted yet: this shift is above the order' : ''),
      }
    }
    case 'off':
      return {
        text: 'x',
        icons: day.by === 'hand' ? [Pencil] : [],
        words: [OFF_WORDS[day.why], day.elsewhere ? 'recorded at another store' : null, day.by === 'hand' ? 'set by hand' : null]
          .filter(Boolean)
          .join(', '),
      }
    case 'half': {
      const side = day.side === 'no_end' ? 'No End' : 'No Start'
      return { text: side, icons: [], words: `${side}: half of the sound-off is missing` }
    }
    case 'round':
      return {
        text: String(day.typed),
        icons: [TriangleAlert],
        words: `${day.typed} hours typed, ${day.ordered} ordered. To decide, in no total yet`,
      }
    case 'decide':
      return {
        text: day.hours === null ? 'No hours' : String(day.hours),
        icons: [TriangleAlert],
        words: `${day.hours === null ? '' : `${day.hours} hours. `}${DECIDE_WORDS[day.why]}. In no total yet`,
      }
    case 'waiting':
      return {
        text: day.held === undefined ? '' : String(day.held),
        icons: [Clock],
        words: `${day.held === undefined ? '' : `${day.held} hours. `}Waiting for an answer, in no total yet`,
      }
    case 'look_again':
      return {
        text: valueWords(day.saved).text,
        icons: [TriangleAlert],
        words: `Look again: the record changed since this day was saved. Saved as ${valueWords(day.saved).words}`,
      }
  }
}

export function DayMark({ day }: { day: ViewDay }) {
  const { text, icons } = dayLook(day)
  return (
    <span className="inline-flex flex-wrap items-center justify-center gap-1">
      {text && <span>{text}</span>}
      {icons.map((Icon, i) => <Icon key={i} aria-hidden="true" className="size-3 shrink-0" />)}
    </span>
  )
}

/** One day as a full row: a label (a date on the phone, a guard in One day), the mark and, in words, what it means. */
export function DayRow({ label, name, day, onOpen }: {
  label: string
  /** For a screen reader: who and which day. */
  name: string
  day: ViewDay
  onOpen: (anchor: HTMLElement) => void
}) {
  return (
    <Button
      type="button"
      variant="outline"
      className={cn(TAP_ALWAYS, 'h-auto w-full flex-wrap justify-between gap-x-3 gap-y-1 whitespace-normal py-2 text-left font-normal')}
      aria-label={`${name}: ${dayLook(day).words}`}
      onClick={(e) => onOpen(e.currentTarget)}
    >
      <span className="min-w-0 break-words font-medium">{label}</span>
      <span className="ml-auto font-semibold"><DayMark day={day} /></span>
      {day.mark !== 'count' && <span className="w-full break-words text-xs text-muted-foreground">{dayLook(day).words}</span>}
      {day.mark === 'count' && day.uncounted && (
        <span className="w-full break-words text-xs text-muted-foreground">Not counted yet: this shift is above the order</span>
      )}
    </Button>
  )
}
