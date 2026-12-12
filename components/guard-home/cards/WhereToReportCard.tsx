import { createClient } from '@/lib/supabase/server'
import { CardShell } from '@/components/dashboard/CardShell'
import { getGuardWhereToReport } from '@/lib/dashboard/role-home/fetchers/guard/where-to-report'
import { PhoneNumber } from '@/components/PhoneNumber'
import type { RoleHomeContext } from '@/lib/dashboard/role-home/types'
import { TAP_ALWAYS } from '@/lib/ui/tap-target'

export default async function WhereToReportCard({ ctx }: { ctx: RoleHomeContext }) {
  const supabase = await createClient()
  const w = ctx.employeeId ? await getGuardWhereToReport(supabase, ctx.employeeId) : null
  return (
    <CardShell cardKey="gd-where-to-report" title="Where to report" subtitle={w?.shift ? `${w.shift} shift` : 'Your post'}>
      {!w?.detachmentName ? (
        <p className="text-sm text-slate-500">No assigned detachment.</p>
      ) : (
        <div className="space-y-1 text-sm text-slate-700">
          <p className="font-medium text-slate-900">{w.detachmentName}</p>
          {w.address && <p className="text-slate-600">{w.address}</p>}
          {w.mapHref && (
            <a
              href={w.mapHref}
              target="_blank"
              rel="noopener noreferrer"
              // a Link/anchor is a non-replaced inline box — inline-flex makes min-height apply.
              className={`inline-flex items-center text-xs font-medium text-blue-600 ${TAP_ALWAYS}`}
            >
              Open in Maps →
            </a>
          )}
          {w.supervisorName && (
            <p className="pt-1 text-xs text-slate-500">
              {w.supervisorRole ?? 'Supervisor'}: <span className="text-slate-700">{w.supervisorName}</span>
            </p>
          )}
          {w.supervisorPhone && <PhoneNumber value={w.supervisorPhone} className="text-xs" />}
        </div>
      )}
    </CardShell>
  )
}
