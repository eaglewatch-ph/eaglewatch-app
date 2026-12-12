import { createClient } from '@/lib/supabase/server'
import { CardShell } from '@/components/dashboard/CardShell'
import { getSaInspectionsFiled } from '@/lib/dashboard/role-home/fetchers/sa/inspections-filed'
import type { RoleHomeContext } from '@/lib/dashboard/role-home/types'

export default async function InspectionsFiledCard({ ctx }: { ctx: RoleHomeContext }) {
  const supabase = await createClient()
  const result = ctx.employeeId
    ? await getSaInspectionsFiled(supabase, ctx.employeeId)
    : ({ ok: true, total: 0 } as const)

  // A failed read is unknown, never "0 filed": same shell as PayrollStatusCard's unavailable branch (hero "—", amber text).
  if (!result.ok) {
    return (
      <CardShell
        cardKey="sa-inspections-filed"
        title="Inspections filed"
        subtitle="this period"
        heroNum="—"
        severity="warn"
      >
        <p className="text-sm text-amber-700 py-1">
          Couldn&apos;t load your inspections — this is not a zero.
        </p>
      </CardShell>
    )
  }

  const { total } = result
  return (
    <CardShell
      cardKey="sa-inspections-filed"
      title="Inspections filed"
      subtitle="this period"
      heroNum={total}
      severity="ok"
    >
      <p className="text-sm text-gray-600 py-1">
        {total === 0
          ? 'No inspections filed this period.'
          : `${total} inspection${total === 1 ? '' : 's'} filed this period.`}
      </p>
    </CardShell>
  )
}
