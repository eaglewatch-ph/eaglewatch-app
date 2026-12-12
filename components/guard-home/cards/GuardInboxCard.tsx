import { createClient } from '@/lib/supabase/server'
import { CardShell } from '@/components/dashboard/CardShell'
import { CardItemList } from '@/components/dashboard/CardItemList'
import { getGuardInbox } from '@/lib/dashboard/role-home/fetchers/guard/inbox'
import type { RoleHomeContext } from '@/lib/dashboard/role-home/types'

export default async function GuardInboxCard({ ctx }: { ctx: RoleHomeContext }) {
  const supabase = await createClient()
  const { unread, latest } = await getGuardInbox(supabase, ctx.viewerUserId)
  // href makes the row itself tappable (CardItemList links when present) —
  // the expiry nudge and renewal decisions deep-link straight to My Documents
  // instead of routing the guard through the notifications page first.
  const items = latest.map((n) => ({ id: n.id, name: n.title, subText: n.body, href: n.href ?? undefined }))
  // In super-admin preview, this reads the admin's own inbox (RLS-self), not the
  // subject guard's — flag it in the subtitle so the previewer isn't misled.
  const subtitle = ctx.previewEmployeeId ? 'unread (your data)' : 'unread'
  return (
    <CardShell cardKey="gd-inbox" title="Inbox" subtitle={subtitle}
      heroNum={unread} severity={unread > 0 ? 'warn' : 'ok'} viewAllHref="/dashboard/notifications">
      <CardItemList items={items} emptyMessage="No unread messages." maxVisible={3} />
    </CardShell>
  )
}
