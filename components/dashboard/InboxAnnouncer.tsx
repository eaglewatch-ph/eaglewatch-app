// components/dashboard/InboxAnnouncer.tsx
// Debounced aria-live region for inbox arrival announcements.
// Mounted as a sibling to the inbox card. Receives "arrivals" via a queue
// hook owned by ActionInboxCard.
'use client'

import { useEffect, useState } from 'react'

export type AnnouncementQueueEntry = { id: string; priority: 'critical' | 'high'; title: string }

const DEBOUNCE_MS = 1500

export function InboxAnnouncer({ queue }: { queue: AnnouncementQueueEntry[] }) {
  const [announcement, setAnnouncement] = useState<string>('')

  useEffect(() => {
    if (queue.length === 0) return
    const t = setTimeout(() => {
      if (queue.length === 1) {
        const e = queue[0]
        setAnnouncement(`1 new ${e.priority} notification: ${e.title}`)
      } else {
        setAnnouncement(`${queue.length} new urgent notifications`)
      }
    }, DEBOUNCE_MS)
    return () => clearTimeout(t)
  }, [queue])

  return (
    <div role="status" aria-live="polite" className="sr-only" id="inbox-announce">
      {announcement}
    </div>
  )
}
