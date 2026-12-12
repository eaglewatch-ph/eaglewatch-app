'use client'
// components/supervisors-portal/cards/LiveInboxCard.tsx
//
// The role-home Inbox card's frame. The card itself is a server component, so
// anything it decides is frozen at render; this reads the portal's shared
// unread count so the number AND the dim-at-zero look move together with the
// bell and tab badge. Deciding the dim on the server while the number was live
// showed a grey 0 in a bright card after "Mark all read" (and an amber 1 in a
// dimmed one when a notification arrived). `serverUnread` is the fallback
// until the shared count loads (and outside the portal provider).

import type { ReactNode } from 'react'
import { CardShell } from '@/components/dashboard/CardShell'
import { useUnreadNotifications } from '@/components/notifications/UnreadNotificationsProvider'

export function LiveInboxCard({ serverUnread, viewAllHref, children }: {
  serverUnread: number
  viewAllHref: string
  children: ReactNode
}) {
  const { unread: live } = useUnreadNotifications()
  const unread = live ?? serverUnread
  return (
    // heroSlot, not heroNum: CardShell's own number is grey/plain; this one is
    // amber when there is something unread (CardShell's severity colours).
    <CardShell
      cardKey="sup-inbox" title="Inbox" subtitle="unread"
      heroSlot={
        <div className={`text-2xl font-bold tabular-nums leading-none ${unread > 0 ? 'text-amber-600' : 'text-gray-400'}`}>
          {unread}
        </div>
      }
      empty={unread === 0}
      viewAllHref={viewAllHref}
    >
      {children}
    </CardShell>
  )
}
