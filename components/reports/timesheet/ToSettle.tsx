'use client'

// What is still open at one store, in the order the rules give it, each with what can be pressed for it.
import { useState } from 'react'
import { PhtDate } from '@/components/datetime/PhtDate'
import { formatShortDatePHT } from '@/lib/datetime/pht'
import type { WaitingItem } from '@/lib/timesheet/filters'
import type { OpenItem } from '@/lib/timesheet/store-state'
import type { RequestKind, Shift } from '@/lib/timesheet/types'
import type { FullView, ViewRequest } from '@/lib/timesheet/view'
import { cn } from '@/lib/utils'
import AddGuard from './AddGuard'
import { dayLook } from './DayCell'
import FillBox from './FillBox'
import NoOrder from './NoOrder'
import OffBox from './OffBox'
import type { Paint } from './press'
import RoundedList from './RoundedList'
import ShiftDecision from './ShiftDecision'
import WaitingForYou from './WaitingForYou'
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

/** Waiting for you shows every open question of the view, so its item is not listed here too. */
export const listedItems = (view: FullView): OpenItem[] =>
  view.items.filter((i) => i.kind !== 'waiting' || !view.requests.some((q) => q.id === i.requestId))

function words(view: FullView, item: OpenItem): string {
  if (item.kind === 'waiting') return 'Waiting for an answer'
  if (item.kind === 'no_order') return 'No order on file for this store: the shift lengths are needed'
  if (item.kind === 'own_line') return 'Your own hours. Somebody else must check them'
  if (item.kind === 'round') return 'Rounded hours to accept'
  if (item.kind === 'shift_short' || item.kind === 'shift_over' || item.kind === 'shift_hours') return shiftWords(view, item)
  const day = view.lines.find((l) => l.guardId === item.guardId)?.days[view.dates.indexOf(item.date ?? '')]
  return day ? dayLook(day).words : 'To settle'
}

export default function ToSettle({ view, onStore, ownLines }: { view: FullView; onStore: Paint; ownLines?: string[] }) {
  const [fill, setFill] = useState<{ shift: Shift; n: number } | null>(null)
  const items = listedItems(view)
  return (
    <div className="space-y-3">
      {items.length > 0 && (
        <section className="space-y-1">
          <h4 className="text-sm font-semibold">To settle ({items.length})</h4>
          <ol className="divide-y text-sm">
            {items.map((item, i) => (
              <li key={`${item.kind}|${item.guardId}|${item.date}|${item.shift}|${item.requestId}|${i}`} className={cn('space-y-1 py-2 break-words', item.greyed && 'text-muted-foreground')}>
                <p className="flex flex-wrap gap-x-2">
                  {item.guardId && <span className="font-medium">{nameOf(view, item.guardId)}</span>}
                  {item.date && <PhtDate ymd={item.date} />}
                  {item.shift && <span>{SHIFT_WORDS[item.shift]}</span>}
                </p>
                <p>{words(view, item).replace(/\.$/, '')}.{item.greyed ? ' Comes after the days above.' : ''}</p>
                {item.kind === 'round' && <RoundedList view={view} onStore={onStore} />}
                {item.kind === 'no_order' && <NoOrder view={view} onStore={onStore} />}
                {(item.kind === 'shift_short' || item.kind === 'shift_over' || item.kind === 'shift_hours') && (
                  <ShiftDecision view={view} item={item} onStore={onStore} onFill={(shift) => setFill((was) => ({ shift, n: (was?.n ?? 0) + 1 }))} />
                )}
              </li>
            ))}
          </ol>
        </section>
      )}
      <WaitingForYou view={view} onStore={onStore} ownLines={ownLines} />
      <FillBox key={fill?.n ?? 0} view={view} onStore={onStore} start={fill?.shift} />
      <OffBox view={view} onStore={onStore} />
      <AddGuard view={view} onStore={onStore} />
    </div>
  )
}
