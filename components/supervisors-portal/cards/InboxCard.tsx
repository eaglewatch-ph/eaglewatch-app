import { CardItemList } from '@/components/dashboard/CardItemList'
import { getInboxForViewer } from '@/lib/dashboard/role-home/fetchers/inbox'
import type { RoleHomeContext } from '@/lib/dashboard/role-home/types'
import { LiveInboxCard } from './LiveInboxCard'

export default async function InboxCard({ ctx }: { ctx: RoleHomeContext }) {
  const { unread, latest } = await getInboxForViewer(ctx.viewerUserId)
  const items = latest.map((n) => ({ id: n.id, name: n.title, subText: n.body }))
  return (
    // The frame is a client component so its number and its dim-at-zero both
    // follow the portal's shared unread count (bell + tab badge) instead of
    // freezing at this server render. Only plain data and server-rendered
    // children cross the boundary.
    <LiveInboxCard serverUnread={unread} viewAllHref="/dashboard/supervisors-portal/notifications">
      <CardItemList items={items} emptyMessage="No unread messages." maxVisible={3} />
    </LiveInboxCard>
  )
}
