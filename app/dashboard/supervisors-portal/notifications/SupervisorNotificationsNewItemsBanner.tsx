'use client'

import { TapToRefreshBanner } from '@/components/admin/TapToRefreshBanner'
import { useRealtimeNewRows } from '@/components/admin/useRealtimeNewRows'

/**
 * "N new notifications — tap to refresh" pill for the supervisor notifications
 * inbox. Subscribes to supervisor_notifications INSERTs and reports how many
 * have arrived since load. Banner-only — refresh on tap — so scroll / expanded
 * state is never yanked (mirrors SoundoffNewItemsBanner / the #546 pattern).
 *
 * Scoped to the viewer's OWN rows via the `userId` predicate. RLS
 * (`supervisor_notifications_select_own` = recipient_user_id = auth.uid())
 * already delivers only the recipient's rows to a supervisor, so the predicate
 * is redundant for them. It IS load-bearing for ADMINS, who can also view this
 * page (`requireSupervisorOrAdmin`) and — via the admin realtime-read policy —
 * would otherwise receive every supervisor's INSERTs, mismatching the list
 * (which is filtered to `access.userId`).
 */
export function SupervisorNotificationsNewItemsBanner({ userId }: { userId: string }) {
  const { newCount, reset } = useRealtimeNewRows({
    table: 'supervisor_notifications',
    channelName: 'supervisor-inbox-new-items',
    event: 'INSERT',
    predicate: (row) => row.recipient_user_id === userId,
  })

  return <TapToRefreshBanner newCount={newCount} onRefreshed={reset} noun="notification" />
}
