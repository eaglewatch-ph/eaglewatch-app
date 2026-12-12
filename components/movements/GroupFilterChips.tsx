'use client'

import { cn } from '@/lib/utils'
import { TAP_MD } from '@/lib/ui/tap-target'

export type GroupChip<K extends string> = { key: K; label: string; count: number }

/** One row of filter chips (design system FilterChip): a single sideways-scrolling line on phones, wrapping on desktop.
 *  Replaces Out Guards' pill tabs and New Guards' three stacked sections. */
export default function GroupFilterChips<K extends string>({
  label,
  chips,
  selected,
  onSelect,
}: {
  label: string
  chips: GroupChip<K>[]
  selected: K
  onSelect: (k: K) => void
}) {
  return (
    <div role="group" aria-label={label} className="flex flex-nowrap gap-2 overflow-x-auto md:flex-wrap md:overflow-visible">
      {chips.map((c) => {
        const pressed = c.key === selected
        return (
          <button
            key={c.key}
            type="button"
            aria-pressed={pressed}
            onClick={() => onSelect(c.key)}
            className={cn(
              TAP_MD,
              'inline-flex h-8 shrink-0 items-center gap-2 whitespace-nowrap rounded-full border border-gray-300 px-3 text-sm font-medium text-gray-900 hover:bg-gray-50',
              pressed && 'border-2 border-[var(--primary)] bg-gray-100',
            )}
          >
            {c.label}{' '}
            <span className={cn('tabular-nums', pressed ? 'text-gray-900' : 'text-gray-500')}>{c.count}</span>
          </button>
        )
      })}
    </div>
  )
}
