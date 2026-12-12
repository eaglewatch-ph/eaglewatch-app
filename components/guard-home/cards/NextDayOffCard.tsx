import { createClient } from '@/lib/supabase/server'
import { CardShell } from '@/components/dashboard/CardShell'
import { getGuardNextDayOff } from '@/lib/dashboard/role-home/fetchers/guard/day-off'
import { formatDatePHT } from '@/lib/datetime/pht'
import type { RoleHomeContext } from '@/lib/dashboard/role-home/types'

export default async function NextDayOffCard({ ctx }: { ctx: RoleHomeContext }) {
  const supabase = await createClient()
  const date = ctx.employeeId ? await getGuardNextDayOff(supabase, ctx.employeeId) : null
  return (
    <CardShell cardKey="gd-next-day-off" title="Next day-off" subtitle="approved">
      <p className="text-sm text-slate-700">{date ? formatDatePHT(date) : 'None scheduled.'}</p>
    </CardShell>
  )
}
