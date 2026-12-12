'use client'
// components/uir-stats/NotableChanges.tsx — the strip under the summary (spec §7).
// Every rule needs a previous window, so with comparison off this renders a single
// prompt rather than an empty box: an empty strip and a strip that cannot be
// computed look identical, and only one of them is the user's to fix.
import { TAP_MD } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'
import type { Insight, InsightKind } from '@/lib/uir-stats/insights'
import type { Drill } from '@/lib/uir-stats/view'

const TONE: Record<InsightKind, string> = {
  blue: 'border-blue-300 bg-blue-50 text-blue-900',
  spike: 'border-rose-200 bg-rose-50 text-rose-900',
  streak: 'border-orange-200 bg-orange-50 text-orange-900',
  backlog: 'border-amber-200 bg-amber-50 text-amber-900',
  unassigned: 'border-violet-200 bg-violet-50 text-violet-900',
  compliance: 'border-gray-200 bg-gray-50 text-gray-800',
}

const KIND_LABEL: Record<InsightKind, string> = {
  blue: 'Code Blue', spike: 'Spike', streak: 'Repeat', backlog: 'Backlog',
  unassigned: 'Unassigned', compliance: 'Compliance',
}

type Props = {
  insights: Insight[]
  /** False when the page is not comparing; the strip then explains how to switch it on. */
  comparing: boolean
  /** Comparison is on but the window before this one ends before the earliest record, so there is nothing to compare with. */
  noPriorData?: boolean
  onCompare: () => void
  onDrill: (card: string, drill: Drill[]) => void
}

export function NotableChanges({ insights, comparing, noPriorData = false, onCompare, onDrill }: Props) {
  if (comparing && noPriorData) {
    return (
      <p className="rounded-xl border border-gray-200 bg-white px-4 py-3 text-sm text-gray-600">
        There is no earlier data to compare this period with, so no changes are shown.
      </p>
    )
  }
  if (!comparing) {
    return (
      <p className="rounded-xl border border-dashed border-gray-300 bg-white px-4 py-3 text-sm text-gray-600">
        Notable changes compare this period with the one before it.{' '}
        <button type="button" onClick={onCompare} className={cn(TAP_MD, 'rounded px-1 font-medium text-blue-700 underline')}>
          Turn comparison on
        </button>
      </p>
    )
  }
  if (insights.length === 0) {
    return (
      <p className="rounded-xl border border-gray-200 bg-white px-4 py-3 text-sm text-gray-600">
        Nothing unusual against the previous period — no Code Blue, no doubling, no repeat streak, and every backlog inside target.
      </p>
    )
  }
  return (
    <section aria-label="Notable changes" className="grid grid-cols-1 gap-2">
      <h2 className="text-[13px] font-semibold uppercase tracking-wide text-gray-500">Notable changes</h2>
      <ul className="grid grid-cols-1 gap-2 md:grid-cols-2">
        {insights.map((i) => (
          <li key={i.id} className={cn('rounded-lg border px-3 py-2 text-sm', TONE[i.kind])}>
            <span className="mr-2 rounded bg-white/70 px-1.5 py-0.5 text-[10px] font-bold uppercase tracking-wide">{KIND_LABEL[i.kind]}</span>
            {i.text}
            {i.drill && (
              <button type="button" onClick={() => onDrill(i.drill!.card, i.drill!.drill)}
                className={cn(TAP_MD, 'ml-2 rounded px-1 text-xs font-medium underline')}>
                Show me
              </button>
            )}
          </li>
        ))}
      </ul>
    </section>
  )
}
