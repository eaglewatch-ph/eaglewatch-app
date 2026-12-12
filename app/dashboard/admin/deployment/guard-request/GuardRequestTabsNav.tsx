// app/dashboard/admin/deployment/guard-request/GuardRequestTabsNav.tsx
//
// Tabs nav for the Guard Request admin page. Three tabs live on the same
// route, differentiated by ?tab=. Active state computed from the passed-in
// `active` prop. Carries the user's q/type/det/per_page filters across
// tab switches so navigation doesn't drop state. Per-status pagination
// (*_page params) resets — each tab gets its own logical paging.

import type { ReactNode } from 'react'
import { TAP_MD } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'

type Tab = { id: 'queue' | 'all' | 'calendar'; label: string }

const TABS: Tab[] = [
  { id: 'queue',    label: 'Queue' },
  { id: 'all',      label: 'All Requests' },
  { id: 'calendar', label: 'Calendar' },
]

type Props = {
  active: 'queue' | 'all' | 'calendar'
  // The current searchParams object so we can preserve filters across tab switches.
  // Keep this loose — the page reads many keys.
  searchParams: Record<string, string | undefined>
}

export default function GuardRequestTabsNav({ active, searchParams }: Props): ReactNode {
  // Carry q/type/det/per_page across switches. Drop per-status page params (each
  // tab has its own pagination scope).
  const carry = new URLSearchParams()
  for (const k of ['q', 'type', 'det', 'per_page']) {
    const v = searchParams[k]
    if (v) carry.set(k, v)
  }

  return (
    <nav className="flex gap-2 border-b border-gray-200 mb-2" aria-label="Guard Request tabs">
      {TABS.map((t) => {
        const params = new URLSearchParams(carry)
        params.set('tab', t.id)
        const isActive = t.id === active
        return (
          <a
            key={t.id}
            href={`?${params.toString()}`}
            aria-current={isActive ? 'page' : undefined}
            className={cn(
              TAP_MD,
              'inline-flex items-center md:inline text-sm px-3 py-2 border-b-2',
              isActive
                ? 'border-gray-900 text-gray-900'
                : 'border-transparent text-gray-600 hover:text-gray-900',
            )}
          >
            {t.label}
          </a>
        )
      })}
    </nav>
  )
}
