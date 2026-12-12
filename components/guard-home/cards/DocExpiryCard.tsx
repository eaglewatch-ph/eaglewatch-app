import { createClient } from '@/lib/supabase/server'
import { CardShell } from '@/components/dashboard/CardShell'
import { CardItemList } from '@/components/dashboard/CardItemList'
import { getGuardExpiringDocs } from '@/lib/dashboard/role-home/fetchers/guard/documents'
import type { RoleHomeContext } from '@/lib/dashboard/role-home/types'

export default async function DocExpiryCard({ ctx }: { ctx: RoleHomeContext }) {
  const supabase = await createClient()
  const { chases, pendingCount } = ctx.employeeId
    ? await getGuardExpiringDocs(supabase, ctx.employeeId)
    : { chases: [], pendingCount: 0 }
  const items = chases.map((d) => ({
    id: d.key,
    name: d.label,
    subText:
      d.kind === 'rejected' ? 'Renewal rejected — re-file'
      : d.kind === 'expired' ? 'Expired'
      : `Expires in ${d.daysLeft} day${d.daysLeft === 1 ? '' : 's'}`,
    rightSeverity: (d.kind === 'expiring' ? 'warn' : 'danger') as 'warn' | 'danger',
  }))
  return (
    <CardShell
      cardKey="gd-doc-expiry"
      title="Expiring documents"
      subtitle={pendingCount > 0 ? `${pendingCount} renewal${pendingCount === 1 ? '' : 's'} awaiting review` : 'your documents on file'}
      heroNum={chases.length}
      severity={chases.some((d) => d.kind !== 'expiring') ? 'danger' : chases.length > 0 ? 'warn' : 'ok'}
      viewAllHref="/dashboard/documents"
    >
      <CardItemList items={items} emptyMessage="No documents expiring soon." maxVisible={3} />
    </CardShell>
  )
}
