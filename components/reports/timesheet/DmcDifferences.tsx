'use client'

// The days where what this page saved differs from the DMC's record, so nobody finds them by surprise.
import { formatShortDatePHT } from '@/lib/datetime/pht'
import type { DayValue } from '@/lib/timesheet/day-state'
import type { Difference, FullView } from '@/lib/timesheet/view'
import { TAP_ALWAYS } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'
import { valueWords } from './DayCell'
import { SHIFT_WORDS } from './ToSettle'

function words(value: DayValue | null, shift: boolean): string {
  if (!value) return 'nothing'
  const { text, words } = valueWords(value)
  if (value.kind === 'other_store') return text
  if (value.kind !== 'worked') return words
  return shift && value.shift ? `${text} (${SHIFT_WORDS[value.shift].toLowerCase()})` : text
}

/** "page 12, DMC nothing". The shift is named only where the hours alone read the same. */
function line({ page, dmc }: Difference): string {
  const shift = page.kind === 'worked' && dmc?.kind === 'worked' && page.hours === dmc.hours
  return `page ${words(page, shift)}, DMC ${words(dmc, shift)}`
}

export default function DmcDifferences({ view }: { view: FullView }) {
  const n = view.differences.length
  if (!n) return null
  const name = (id: string) => view.names[id] ?? 'Name not on file'
  const rows = [...view.differences].sort((a, b) => name(a.guardId).localeCompare(name(b.guardId)) || a.date.localeCompare(b.date))
  return (
    <details className="text-sm">
      <summary className={cn(TAP_ALWAYS, 'cursor-pointer py-3 font-semibold')}>
        Differences from the DMC ({n} {n === 1 ? 'day' : 'days'})
      </summary>
      <ul className="divide-y">
        {rows.map((d) => (
          <li key={`${d.guardId}|${d.date}`} className="break-words py-2">
            <span className="font-medium">{name(d.guardId)}</span>, {formatShortDatePHT(d.date)}: {line(d)}
          </li>
        ))}
      </ul>
    </details>
  )
}
