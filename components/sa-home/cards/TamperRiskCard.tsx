import { createClient } from '@/lib/supabase/server'
import { CardShell } from '@/components/dashboard/CardShell'
import { CardItemList } from '@/components/dashboard/CardItemList'
import { getSaTamperRiskSoundoffs } from '@/lib/dashboard/role-home/fetchers/sa/tamper-risk'
import type { RoleHomeContext } from '@/lib/dashboard/role-home/types'

export default async function TamperRiskCard({ ctx }: { ctx: RoleHomeContext }) {
  const supabase = await createClient()
  const { flags, high, medium } = await getSaTamperRiskSoundoffs(supabase, ctx.detachmentIds)

  const heroNum = high + medium
  const severity = high > 0 ? 'danger' : medium > 0 ? 'warn' : 'ok'

  const items = flags.slice(0, 5).map((f) => ({
    id: f.id,
    name: `${f.level === 'high' ? 'High' : 'Medium'} · ${f.reasons[0] ?? 'Unknown reason'}`,
    subText: f.detachmentId ? `Det: ${f.detachmentId.slice(0, 8)}…` : undefined,
  }))

  return (
    <CardShell
      cardKey="sa-tamper-risk"
      title="Tamper-risk sound-offs"
      subtitle="flagged today"
      heroNum={heroNum}
      severity={severity}
      viewAllHref="/dashboard/reports/securityassistant/soundoff"
    >
      <CardItemList
        items={items}
        emptyMessage="No tamper-risk sound-offs today."
        maxVisible={5}
      />
    </CardShell>
  )
}
