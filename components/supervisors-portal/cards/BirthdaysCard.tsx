import { CardShell } from '@/components/dashboard/CardShell'
import { CardItemList } from '@/components/dashboard/CardItemList'
import { getBirthdaysForDetachments } from '@/lib/dashboard/role-home/fetchers/birthdays'
import type { RoleHomeContext } from '@/lib/dashboard/role-home/types'

const fmt = (d: string): string =>
  new Date(d + 'T12:00:00Z').toLocaleDateString('en-PH', { month: 'short', day: 'numeric', timeZone: 'Asia/Manila' })

export default async function BirthdaysCard({ ctx }: { ctx: RoleHomeContext }) {
  const bdays = await getBirthdaysForDetachments(ctx.detachmentIds, 7)
  if (bdays.length === 0) return null
  const items = bdays.map((b) => ({
    id: b.id, name: b.name,
    rightLabel: b.daysUntil === 0 ? 'Today 🎂' : fmt(b.date),
    rightSeverity: 'ok' as const,
  }))
  return (
    <CardShell cardKey="sup-birthdays" title="Birthdays" subtitle="this week"
      heroNum={bdays.length} severity="ok">
      <CardItemList items={items} maxVisible={5} />
    </CardShell>
  )
}
