import { CardItemList } from '@/components/dashboard/CardItemList'
import { getInboxForViewer } from '@/lib/dashboard/role-home/fetchers/inbox'
import { portalScopeHref } from '@/components/nav/portal-nav-config'
import type { RoleHomeContext } from '@/lib/dashboard/role-home/types'
import { LiveInboxCard } from './LiveInboxCard'

export default async function InboxCard({ ctx }: { ctx: RoleHomeContext }) {
  const { unread, latest } = await getInboxForViewer(ctx.viewerUserId)
  const items = latest.map((n) => ({ id: n.id, name: n.title, subText: n.body }))
  return (
    // The frame is a client component so its number, and whether it shows at
    // all, follow the portal's shared unread count (bell + tab badge) instead of
    // freezing at this server render. Only plain data and server-rendered
    // children cross the boundary.
    <LiveInboxCard serverUnread={unread} viewAllHref={portalScopeHref('/dashboard/supervisors-portal/notifications', ctx.portalScope ?? {})}>
      {/* Read at 0 and revealed by a later notice, the card has no list: no "none unread" under a count. */}
      {items.length > 0 && <CardItemList items={items} maxVisible={3} />}
    </LiveInboxCard>
  )
}
