'use client'

// components/dashboard/activity/ActivityEventItem.tsx
// One activity event row — shared by the dashboard card (variant 'card'),
// the view-all feed and the drawer (variant 'page'). The <li> wrapper
// (padding / hover / dividers) stays with each consumer.

import Link from 'next/link'
import { formatPhtRelative } from '@/lib/datetime/pht'
import { cn } from '@/lib/utils'
import { TAP_MD } from '@/lib/ui/tap-target'
import type { ActivityEvent } from '@/lib/dashboard/activity/types'

type Variant = 'card' | 'page'

// `block` is spelled at the call site, not here: the guard's box check reads
// the element's own class string and cannot follow a Record lookup. Keeping it
// in one place also keeps `line-clamp-1` (which sets its own `display`) as the
// only display declaration in this map.
const TITLE_CLS: Record<Variant, string> = {
  card: 'text-xs font-medium text-gray-800 hover:text-blue-600 line-clamp-1',
  page: 'text-sm font-medium text-gray-800 hover:text-blue-600 line-clamp-1',
}
const SUB_CLS: Record<Variant, string> = {
  card: 'text-[11px] text-gray-400 line-clamp-1 mt-0.5',
  page: 'text-xs text-gray-400 line-clamp-1 mt-0.5',
}
const TIME_CLS: Record<Variant, string> = {
  card: 'shrink-0 text-[10px] text-gray-400 tabular-nums mt-0.5',
  page: 'shrink-0 text-xs text-gray-400 tabular-nums mt-0.5',
}
// The feed rows historically used a wider title↔time gap than the card.
const ROW_CLS: Record<Variant, string> = {
  card: 'flex items-start justify-between gap-2 min-w-0',
  page: 'flex items-start justify-between gap-3 min-w-0',
}

type Props = {
  event: ActivityEvent
  variant: Variant
  /** Blue "new since last seen" dot (drawer only). */
  isNew?: boolean
  /** Called when the title link is clicked (drawer uses this to close). */
  onNavigate?: () => void
  // Server-computed — never derive from Date.now() here, or the server HTML
  // and the device clock can disagree and fail hydration.
  nowSec: number
}

export function ActivityEventItem({ event, variant, isNew, onNavigate, nowSec }: Props) {
  const relTime = formatPhtRelative(Math.floor(Date.parse(event.occurredAt) / 1000), nowSec)
  return (
    <div className={ROW_CLS[variant]}>
      <div className="min-w-0 flex-1">
        <span className="flex items-center gap-1.5 min-w-0">
          {isNew && (
            <span
              className="h-1.5 w-1.5 rounded-full bg-blue-500 shrink-0"
              role="img"
              aria-label="New since last viewed"
            />
          )}
          {/* `block`, not the `inline-flex` an anchor usually takes:
              `line-clamp-1` sets its own display, and a flex box would drop
              the ellipsis. The title is the row's only control, so it is the
              one that has to reach 44px. */}
          <Link
            href={event.href}
            onClick={onNavigate}
            className={cn('block', TITLE_CLS[variant], TAP_MD)}
          >
            {event.title}
          </Link>
        </span>
        {event.subtitle && <p className={SUB_CLS[variant]}>{event.subtitle}</p>}
      </div>
      <span className={TIME_CLS[variant]}>{relTime}</span>
    </div>
  )
}
