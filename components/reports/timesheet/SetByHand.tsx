'use client'

// For the head SA and head office: a store's days set by hand, the guards with no sound-off who were filled in, how the SA knew, and who
// checked the store. The counts per SA and per store are on their lines in the list.
import { PhtDateTime } from '@/components/datetime/PhtDateTime'
import { formatShortDatePHT } from '@/lib/datetime/pht'
import { KNOWN_BY_LABELS } from '@/lib/timesheet/config'
import type { How, KnownBy } from '@/lib/timesheet/types'
import type { FullView } from '@/lib/timesheet/view'
import { TAP_ALWAYS } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'
import { valueWords } from './DayCell'

const HOW_WORDS: Partial<Record<How, string>> = { filled: 'filled in', changed: 'changed', kept: 'kept as saved' }

const knownWords = (by: KnownBy): string =>
  by === 'other' ? 'Known another way: open the day to read the note.' : `${KNOWN_BY_LABELS[by]}.`

export default function SetByHand({ view }: { view: FullView }) {
  if ((view.level !== 'head_sa' && view.level !== 'office') || !view.byHand.length) return null
  const name = (id: string) => view.names[id] ?? 'Name not on file'
  const silent = new Set(view.silent.filter((s) => !s.soundedNow).map((s) => s.guardId))
  const filled = [...new Set(view.byHand.flatMap((d) => (d.how === 'filled' && silent.has(d.guardId) ? [d.guardId] : [])))]
  const rows = [...view.byHand].sort((a, b) => name(a.guardId).localeCompare(name(b.guardId)) || a.date.localeCompare(b.date))
  const n = rows.length
  return (
    <details className="text-sm">
      <summary className={cn(TAP_ALWAYS, 'cursor-pointer py-3 font-semibold')}>
        Set by hand ({n} {n === 1 ? 'day' : 'days'})
      </summary>
      <div className="space-y-2">
        <p className="break-words">
          {view.period?.status === 'checked' && view.period.at
            ? <>Checked{view.period.by ? ` by ${view.period.by}` : ''} on <PhtDateTime value={view.period.at} preset="medium" />.</>
            : 'Not checked yet.'}
        </p>
        {filled.length > 0 && (
          <p className="break-words">Filled in with no sound-off this half month: {filled.map(name).join(', ')}.</p>
        )}
        <ul className="divide-y">
          {rows.map((d) => (
            <li key={`${d.guardId}|${d.date}`} className="break-words py-2">
              <span className="font-medium">{name(d.guardId)}</span>, {formatShortDatePHT(d.date)}: {valueWords(d).words}, {HOW_WORDS[d.how] ?? 'set by hand'}.
              {d.knownBy ? ` ${knownWords(d.knownBy)}` : ''}
            </li>
          ))}
        </ul>
      </div>
    </details>
  )
}
