'use client'
// components/supervisors-portal/cards/LiveInboxCard.tsx
//
// The role-home Inbox card's frame. The card itself is a server component, so
// anything it decides is frozen at render; this reads the portal's shared
// unread count so the number AND whether the card shows move together with the
// bell and tab badge: nothing at 0, back as soon as a notification arrives.
// `serverUnread` is the fallback until the shared count loads (and outside the
// portal provider).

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
  if (unread === 0) return null
  return (
    // heroSlot, not heroNum: CardShell's own number is grey/plain; this one is
    // amber (CardShell's warn colour).
    <CardShell
      cardKey="sup-inbox" title="Inbox" subtitle="unread"
      heroSlot={
        <div className="text-2xl font-bold tabular-nums leading-none text-amber-600">
          {unread}
        </div>
      }
      viewAllHref={viewAllHref}
    >
      {children}
    </CardShell>
  )
}
