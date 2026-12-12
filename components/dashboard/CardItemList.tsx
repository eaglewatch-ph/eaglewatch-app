// components/dashboard/CardItemList.tsx
import Link from 'next/link'
import type { CardData, Severity } from '@/lib/dashboard/types'
import { cn } from '@/lib/utils'
import { TAP_MD } from '@/lib/ui/tap-target'

type CardItemListProps = {
  items: CardData['items']
  emptyMessage?: string
  maxVisible?: number  // default 3 (matches OverdueTagsCard pattern)
}

const rightSeverityColors: Record<Severity, string> = {
  ok: 'text-gray-600',
  warn: 'text-amber-600',
  danger: 'text-red-600',
}

export function CardItemList({ items, emptyMessage = 'No items.', maxVisible = 3 }: CardItemListProps) {
  if (items.length === 0) {
    return <p className="text-sm text-gray-400 py-2">{emptyMessage}</p>
  }
  const visible = items.slice(0, maxVisible)
  return (
    <ul className="divide-y divide-gray-100">
      {visible.map((item) => {
        const sev = item.rightSeverity ?? 'ok'
        const rowContent = (
          <div className="flex items-baseline justify-between gap-3 px-1.5 py-1.5 rounded hover:bg-gray-50 transition-colors">
            <div className="min-w-0 flex-1">
              <p className="text-xs font-medium text-gray-900 truncate">{item.name}</p>
              {item.subText && (
                <p className="text-[10px] text-gray-500 truncate mt-0.5">{item.subText}</p>
              )}
            </div>
            {item.rightLabel && (
              <span
                className={`text-sm font-semibold tabular-nums shrink-0 ${rightSeverityColors[sev]}`}
              >
                {item.rightLabel}
              </span>
            )}
          </div>
        )
        return (
          <li key={item.id}>
            {/* `block`, not `inline-flex`: `rowContent` is a stacked block row
              and a flex box would lay its two halves out side by side. */}
          {item.href ? (
            <Link href={item.href} aria-label={item.name} className={cn('block', TAP_MD)}>
              {rowContent}
            </Link>
          ) : (
            rowContent
          )}
          </li>
        )
      })}
    </ul>
  )
}
