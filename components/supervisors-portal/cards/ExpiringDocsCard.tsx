import { CardShell } from '@/components/dashboard/CardShell'
import { CardItemList } from '@/components/dashboard/CardItemList'
import { getExpiringDocsForDetachments } from '@/lib/dashboard/role-home/fetchers/expiring-docs'
import type { RoleHomeContext } from '@/lib/dashboard/role-home/types'

export default async function ExpiringDocsCard({ ctx }: { ctx: RoleHomeContext }) {
  const docs = await getExpiringDocsForDetachments(ctx.detachmentIds, 30)
  const items = docs.slice(0, 5).map((d) => ({
    id: d.id, name: d.guardName, subText: d.docLabel,
    rightLabel: `${d.daysLeft}d`,
    rightSeverity: (d.daysLeft <= 7 ? 'danger' : 'warn') as 'danger' | 'warn',
  }))
  return (
    <CardShell cardKey="sup-expiring-docs" title="Expiring Docs" subtitle="next 30 days"
      heroNum={docs.length} severity={docs.length > 0 ? 'warn' : 'ok'}
      viewAllHref="/dashboard/supervisors-portal/roster">
      <CardItemList items={items} emptyMessage="No documents expiring soon." maxVisible={5} />
    </CardShell>
  )
}
