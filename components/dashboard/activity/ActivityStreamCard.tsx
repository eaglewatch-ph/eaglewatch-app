// components/dashboard/activity/ActivityStreamCard.tsx
// Server Component — no 'use client'.
// Loads the recent activity stream, RBAC-filters by classification,
// then passes the visible events to the client tab component.

import { CardShell } from '@/components/dashboard/CardShell'
import { getActivityStream } from '@/lib/dashboard/activity/load'
import { getAdminAccess } from '@/lib/admin-rbac/access'
import { canSeeClassification } from '@/lib/dashboard/rbac-visibility'
import { ActivityTabs } from './ActivityTabs'
import { ActivityNudgePill } from './ActivityNudgePill'

export async function ActivityStreamCard() {
  const [{ events, asOfMs }, access] = await Promise.all([
    getActivityStream({ limit: 25 }),
    getAdminAccess(),
  ])

  // Filter events to only those the current admin can see.
  // e.classification is the AdminClassification the event belongs to.
  // canSeeClassification checks the viewer's own classification set —
  // not the section-restriction axis used by canViewSection.
  const visible = events.filter((e) => canSeeClassification(access, e.classification))

  return (
    <CardShell
      cardKey="activity-stream"
      title="Activity Stream"
      subtitle="Recent operational events"
      viewAllHref="/dashboard/admin/activity"
      asOfMs={asOfMs}
      menuSlot={<ActivityNudgePill />}
    >
      <ActivityTabs events={visible} nowSec={Math.floor(Date.now() / 1000)} />
    </CardShell>
  )
}
