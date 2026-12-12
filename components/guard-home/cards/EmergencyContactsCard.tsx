import { createClient } from '@/lib/supabase/server'
import { CardShell } from '@/components/dashboard/CardShell'
import { getGuardWhereToReport } from '@/lib/dashboard/role-home/fetchers/guard/where-to-report'
import { PhoneNumber } from '@/components/PhoneNumber'
import type { RoleHomeContext } from '@/lib/dashboard/role-home/types'

export default async function EmergencyContactsCard({ ctx }: { ctx: RoleHomeContext }) {
  const supabase = await createClient()
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const sb = supabase as any
  const [w, settings] = await Promise.all([
    ctx.employeeId ? getGuardWhereToReport(sb, ctx.employeeId) : Promise.resolve(null),
    sb.from('app_settings').select('key,value').in('key', ['guard.emergency_hotline', 'guard.emergency_hotline_label']),
  ])
  const map = new Map(((settings.data ?? []) as { key: string; value: string }[]).map((r) => [r.key, r.value]))
  const hotline = map.get('guard.emergency_hotline') ?? null
  const hotlineLabel = map.get('guard.emergency_hotline_label') ?? 'Duty officer'
  const hasAny = hotline || w?.supervisorPhone || w?.detachmentPhone
  return (
    <CardShell cardKey="gd-emergency" title="Emergency contacts" subtitle="Call for help">
      {!hasAny ? (
        <p className="text-sm text-slate-500">No contact numbers on file.</p>
      ) : (
        <ul className="space-y-1.5 text-sm">
          {hotline && <li><span className="text-xs text-slate-500">{hotlineLabel}: </span><PhoneNumber value={hotline} className="text-xs" /></li>}
          {w?.supervisorPhone && <li><span className="text-xs text-slate-500">{w.supervisorRole ?? 'Supervisor'}: </span><PhoneNumber value={w.supervisorPhone} className="text-xs" /></li>}
          {w?.detachmentPhone && <li><span className="text-xs text-slate-500">Detachment: </span><PhoneNumber value={w.detachmentPhone} className="text-xs" /></li>}
        </ul>
      )}
    </CardShell>
  )
}
