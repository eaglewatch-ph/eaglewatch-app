import { createClient } from '@/lib/supabase/server'
import { CardShell } from '@/components/dashboard/CardShell'
import { CardItemList } from '@/components/dashboard/CardItemList'
import { getGuardRecentSoundoffs } from '@/lib/dashboard/role-home/fetchers/guard/recent-soundoffs'
import { formatPhtTimeIso } from '@/lib/datetime/pht'
import type { RoleHomeContext } from '@/lib/dashboard/role-home/types'

const TYPE_LABEL: Record<string, string> = { start: 'Start of Duty', end: 'End of Duty', day_off: 'Day Off' }

export default async function RecentSoundoffsCard({ ctx }: { ctx: RoleHomeContext }) {
  const supabase = await createClient()
  const rows = ctx.employeeId ? await getGuardRecentSoundoffs(supabase, ctx.employeeId, 3) : []
  const items = rows.map((r) => ({
    id: r.id, name: TYPE_LABEL[r.type] ?? r.type,
    subText: `${formatPhtTimeIso(r.submittedAt)}${r.detachmentName ? ` · ${r.detachmentName}` : ''}`,
  }))
  return (
    <CardShell cardKey="gd-recent-soundoffs" title="My recent sound-offs" subtitle="last 3"
      viewAllHref="/dashboard/reports/guard/soundoff">
      <CardItemList items={items} emptyMessage="No sound-offs yet." maxVisible={3} />
    </CardShell>
  )
}
