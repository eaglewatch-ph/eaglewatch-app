// components/admin/deployment-stats/CompactEmptyState.tsx
// The empty state of a chart that has nothing to draw for the range (U5): one short line saying why,
// plus the action that helps if there is one — and NO reserved chart height. Used for a whole card
// (StatChartCard `emptyState`) and for ONE chart inside a card that holds several.
import Link from 'next/link'
import { cn } from '@/lib/utils'
import { TAP_MD } from '@/lib/ui/tap-target'

export type CompactEmptyStateProps = {
  text: string
  /** A link that helps: Manual Entry, "Show Feb 2026" … */
  action?: { href: string; label: string }
  className?: string
}

export function CompactEmptyState({ text, action, className }: CompactEmptyStateProps) {
  return (
    <div
      data-compact-empty=""
      className={cn(
        'flex flex-wrap items-center gap-x-3 gap-y-1 rounded-md border border-dashed bg-muted/30 px-3 py-2 text-xs text-muted-foreground',
        className,
      )}
    >
      <span>{text}</span>
      {action && (
        <Link
          href={action.href}
          className={cn('inline-flex items-center font-medium text-primary underline-offset-2 hover:underline', TAP_MD)}
        >
          {action.label}
        </Link>
      )}
    </div>
  )
}
