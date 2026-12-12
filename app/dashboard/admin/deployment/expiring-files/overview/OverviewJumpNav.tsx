// app/dashboard/admin/deployment/expiring-files/overview/OverviewJumpNav.tsx
// Sticky row of jump-to chips for the Overview tab's stacked sections, in the EWDS Tabs look (muted track, the current section a white pill; the
// same classes as the page tabs in ../ExpiringFilesClient.tsx). Real
// `<a href="#id">` anchors — keyboard-accessible and shareable for free,
// no click handler required for the jump itself.
//
// `items` is computed server-side in OverviewTab (which sections actually
// rendered — two are conditional) and handed down as plain data, per the RSC
// serialization boundary rule (no functions across server -> client props).
'use client'

import { useEffect, useState, type ReactNode } from 'react'
import { TAP_MD } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'

export interface JumpNavItem {
  id: string
  label: string
  /** Optional live count after the label (a streamed server slot under its own Suspense: the nav paints before any data). Highlight logic
   *  uses only `id` and the array order, so a badge never changes which chip is active. */
  badge?: ReactNode
}

export default function OverviewJumpNav({ items }: { items: JumpNavItem[] }) {
  const [activeId, setActiveId] = useState<string | null>(null)

  useEffect(() => {
    if (items.length === 0) return
    if (typeof IntersectionObserver === 'undefined') return // degrade gracefully

    const elements = items
      .map((it) => document.getElementById(it.id))
      .filter((el): el is HTMLElement => el != null)
    if (elements.length === 0) return

    const visible = new Set<string>()
    const observer = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          if (entry.isIntersecting) visible.add(entry.target.id)
          else visible.delete(entry.target.id)
        }
        // Topmost visible section wins, in the page's own order — not
        // observer callback order, which is not guaranteed to match.
        const current = items.find((it) => visible.has(it.id))
        setActiveId(current?.id ?? null)
      },
      // Treat a section as "in view" once it clears the sticky bar and is
      // still within the top ~30% of the viewport — reads naturally while
      // scrolling down without waiting for the whole section to pass.
      { rootMargin: '-64px 0px -70% 0px', threshold: 0 },
    )
    for (const el of elements) observer.observe(el)
    return () => observer.disconnect()
  }, [items])

  if (items.length === 0) return null

  return (
    <nav
      aria-label="Overview sections"
      className="sticky top-0 z-10 w-fit max-w-full overflow-x-auto whitespace-nowrap rounded-lg bg-muted p-[3px] text-muted-foreground [-webkit-overflow-scrolling:touch]"
    >
      <ul className="flex items-center gap-2 md:gap-1">
        {items.map((it) => {
          const isActive = it.id === activeId
          return (
            <li key={it.id} className="shrink-0">
              <a
                href={`#${it.id}`}
                aria-current={isActive ? 'true' : undefined}
                className={cn(
                  TAP_MD,
                  'inline-flex items-center justify-center gap-1.5 rounded-md border border-transparent px-3 py-1 text-sm font-medium whitespace-nowrap transition-all',
                  'focus-visible:outline-none focus-visible:border-ring focus-visible:ring-[3px] focus-visible:ring-ring/50',
                  isActive ? 'bg-background text-foreground shadow-sm' : 'text-foreground/60 hover:text-foreground',
                )}
              >
                {it.label}
                {it.badge}
              </a>
            </li>
          )
        })}
      </ul>
    </nav>
  )
}
