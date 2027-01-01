// What is still open at one store, as a plain list in the order the rules give it. Nothing can be pressed here yet.
import { PhtDate } from '@/components/datetime/PhtDate'
import { formatShortDatePHT } from '@/lib/datetime/pht'
import type { WaitingItem } from '@/lib/timesheet/filters'
import type { OpenItem } from '@/lib/timesheet/store-state'
import type { RequestKind } from '@/lib/timesheet/types'
import type { FullView, ViewRequest } from '@/lib/timesheet/view'
import { cn } from '@/lib/utils'
import { dayLook } from './DayCell'
import { shiftFigure } from './shift-figure'

export const WAITING_WHAT: Record<RequestKind, string> = {
  over_order: 'Hours above the order',
  repeat_fill: 'A guard filled in again with no sound-off',
  two_stores: 'Waiting for an answer about two stores',
  sent_up: 'Sent to the head SA',
}
export const WAITING_WHO: Record<WaitingItem['by'], string> = {
  head_sa: 'The head SA or head office answers.',
  office: 'Head office answers.',
  other: 'Somebody else must check these hours.',
}
export const SHIFT_WORDS = { DS: 'Day shift', NS: 'Night shift' } as const
export const requestWords = (q: ViewRequest): string =>
  [`${WAITING_WHAT[q.kind]}.`, q.by ? WAITING_WHO[q.by] : null, q.status === 'held' ? 'On hold.' : null].filter(Boolean).join(' ')

/** A shift that waits, and who answers when its requests agree on that; null when nothing waits. */
export function shiftWaitWords(waits: ViewRequest['by'][]): string | null {
  if (!waits.length) return null
  const [by, ...others] = new Set(waits)
  if (!by || others.length) return 'waiting for an answer'
  // WAITING_WHO's sentence, without its capital and full stop: it follows other words.
  return `waiting: ${WAITING_WHO[by].charAt(0).toLowerCase()}${WAITING_WHO[by].slice(1, -1)}`
}

const nameOf = (view: FullView, guardId: string) => view.names[guardId] ?? 'Name not on file'

/** The rounded days of the other people's lines, one by one. */
function rounded(view: FullView): string[] {
  return view.lines
    .filter((line) => !line.own)
    .flatMap((line) =>
      line.days.flatMap((day, i) =>
        day.mark === 'round'
          ? [
              `${nameOf(view, line.guardId)}, ${formatShortDatePHT(view.dates[i])}: ${day.typed} hours typed, ${day.ordered} ordered` +
                (day.relief === null ? '' : day.relief ? ', the relief arrived' : ', the relief has not arrived or not answered'),
            ]
          : [],
      ),
    )
}

function shiftWords(view: FullView, item: OpenItem): string {
  const s = view.shifts.find((x) => x.date === item.date && x.shift === item.shift)
  if (!s) return 'To settle'
  if (item.kind === 'shift_short') {
    return s.short === 0 ? 'Empty post to look at again' : `${s.short} ${s.short === 1 ? 'guard' : 'guards'} short`
  }
  const { flag } = shiftFigure(view, s)
  if (item.kind === 'shift_over') return `Above the order${flag ? `, ${flag}` : ''}`
  return `Fewer hours than ordered${flag ? `, ${flag}` : ''}`
}

function words(view: FullView, item: OpenItem): string {
  const request = view.requests.find((q) => q.id === item.requestId)
  if (item.kind === 'waiting') return request ? requestWords(request) : 'Waiting for an answer'
  if (item.kind === 'no_order') return 'No order on file for this store: the shift lengths are needed'
  if (item.kind === 'own_line') return 'Your own hours. Somebody else must check them'
  if (item.kind === 'round') return 'Rounded hours to accept'
  if (item.kind === 'shift_short' || item.kind === 'shift_over' || item.kind === 'shift_hours') return shiftWords(view, item)
  const day = view.lines.find((l) => l.guardId === item.guardId)?.days[view.dates.indexOf(item.date ?? '')]
  return day ? dayLook(day).words : 'To settle'
}

export default function ToSettle({ view }: { view: FullView }) {
  if (!view.items.length) return null
  return (
    <section className="space-y-1">
      <h4 className="text-sm font-semibold">To settle ({view.items.length})</h4>
      <ol className="divide-y text-sm">
        {view.items.map((item, i) => (
          <li key={i} className={cn('space-y-1 py-2 break-words', item.greyed && 'text-muted-foreground')}>
            <p className="flex flex-wrap gap-x-2">
              {item.guardId && <span className="font-medium">{nameOf(view, item.guardId)}</span>}
              {item.date && <PhtDate ymd={item.date} />}
              {item.shift && <span>{SHIFT_WORDS[item.shift]}</span>}
            </p>
            <p>{words(view, item).replace(/\.$/, '')}.{item.greyed ? ' Comes after the days above.' : ''}</p>
            {item.kind === 'round' && (
              <ul className="list-disc space-y-1 pl-5">
                {rounded(view).map((line) => <li key={line}>{line}</li>)}
              </ul>
            )}
          </li>
        ))}
      </ol>
    </section>
  )
}
