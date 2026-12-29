'use client'

import Link from 'next/link'
import { cancelPendingUrlDrafts } from '@/lib/url-draft-registry'
import { cn } from '@/lib/utils'
import { TAP_MD } from '@/lib/ui/tap-target'

export type LinkTabItem = { id: string; label: string; href: string }

/**
 * Tabs that are links (each tab is its own URL, `?tab=`): the look of `tabs.tsx` (muted track, the current tab a white pill) without the
 * Radix state. The current link carries `aria-current="page"`. One row; it scrolls sideways on a phone rather than wrapping.
 * Same classes as the 201 Files Audit tab links.
 */
export function LinkTabs({ items, current, label, className }: { items: readonly LinkTabItem[]; current: string; label: string; className?: string }) {
  return (
    <div className={cn('overflow-x-auto', className)}>
      <nav aria-label={label} className="inline-flex items-center gap-1 rounded-lg bg-muted p-[3px] text-muted-foreground md:h-9">
        {items.map((t) => (
          <Link
            key={t.id}
            href={t.href}
            scroll={false}
            // A tab keeps the pathname, so the navigation itself cannot tell it from a filter write.
            onNavigate={cancelPendingUrlDrafts}
            aria-current={t.id === current ? 'page' : undefined}
            className={cn(
              TAP_MD,
              'inline-flex flex-none items-center justify-center gap-1.5 rounded-md border border-transparent px-3 py-1 text-sm font-medium whitespace-nowrap transition-all md:h-[calc(100%-1px)]',
              'focus-visible:outline-none focus-visible:border-ring focus-visible:ring-[3px] focus-visible:ring-ring/50',
              t.id === current ? 'bg-background text-foreground shadow-sm' : 'text-foreground/60 hover:text-foreground',
            )}
          >
            {t.label}
          </Link>
        ))}
      </nav>
    </div>
  )
}
