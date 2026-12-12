'use client'

// components/dashboard/activity/ActivityTabs.tsx
// Client Component: tab-filtered list of activity events.

import { useState } from 'react'
import { ACTIVITY_TABS } from '@/lib/dashboard/activity/types'
import { ActivityEventItem } from './ActivityEventItem'
import { ActivityTabRow } from './ActivityTabRow'
import type { ActivityEvent } from '@/lib/dashboard/activity/types'

const MAX_VISIBLE = 8

type Props = {
  events: ActivityEvent[]
  // Server-computed — never derive from Date.now() here, or the server HTML
  // and the device clock can disagree and fail hydration.
  nowSec: number
}

export function ActivityTabs({ events, nowSec }: Props) {
  const [active, setActive] = useState<string>('all')

  const activeTab = ACTIVITY_TABS.find((t) => t.key === active) ?? ACTIVITY_TABS[0]
  const filtered = events.filter((e) =>
    activeTab.types.length === 0 || activeTab.types.includes(e.type),
  )
  const visible = filtered.slice(0, MAX_VISIBLE)

  return (
    <div className="flex flex-col gap-2">
      {/* Tab row — horizontally scrollable on narrow cards */}
      <ActivityTabRow idPrefix="activity" active={active} onChange={setActive} />

      {/* Event list */}
      <div
        role="tabpanel"
        id="activity-tabpanel"
        aria-labelledby={`activity-tab-${active}`}
      >
        {visible.length === 0 ? (
          <p className="py-4 text-center text-xs text-gray-400">No recent activity.</p>
        ) : (
          <ul className="divide-y divide-gray-100">
            {visible.map((event) => (
              <li key={event.id} className="py-1.5">
                <ActivityEventItem event={event} variant="card" nowSec={nowSec} />
              </li>
            ))}
          </ul>
        )}
      </div>
    </div>
  )
}
