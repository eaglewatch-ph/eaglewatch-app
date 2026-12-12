import Link from 'next/link'
import { createClient } from '@/lib/supabase/server'
import { getAuthUser } from '@/lib/auth'
import { redirect } from 'next/navigation'
import { isAdminRole, activeRolesOf } from '@/lib/roles'
import ReportStatusBadge from '@/components/reports/ReportStatusBadge'
import { cn } from '@/lib/utils'
import { WIDE_PAGE } from '@/lib/ui/page-width'
import { BEYOND_12_GUARD_MESSAGE } from '@/lib/beyond-12/action-types'
import { BEYOND_12_LIST_PATH, BEYOND_12_NEW_PATH } from '@/lib/beyond-12/paths'
import { BEYOND_12_LIST_LIMIT, listBeyond12, normalizeListFilters, type Beyond12ListRow } from '@/lib/beyond-12/read'

export const metadata = { title: 'Beyond 12 Hours' }

export const revalidate = 30

type SearchParams = { status?: string; type?: string; stage?: string; awaiting?: string }

/** One department's acknowledgement as a short cell: a tick, "Pending", or a dash while the report is not Final. */
function ackCell(r: Beyond12ListRow, at: string | null): string {
  if (r.filed_via === 'guard') return r.review_status === 'acknowledged' ? 'Old' : '—'
  if (at) return '✓'
  return r.stage === 'final' ? 'Pending' : '—'
}

export default async function Beyond12HoursListPage({ searchParams }: { searchParams: Promise<SearchParams> }) {
  const raw = await searchParams
  const filters = normalizeListFilters(raw)
  const supabase = await createClient()
  const user = await getAuthUser()
  if (!user) redirect('/login')

  const { data: profile } = await supabase
    .from('profiles').select('roles, status').eq('id', user.id).single<{ roles: string[]; status: string }>()
  const roles = activeRolesOf(profile)
  // Read scope by role tier (isAdminRole), not the write-time-injected 'admin' role.
  const isElevated = isAdminRole(roles) || roles.some((r) => ['sa', 'supervisor'].includes(r))
  // Supervisors and the admin tier file the report (in the supervisor portal); guards no longer do.
  const canSubmit = isAdminRole(roles) || roles.includes('supervisor')

  let countsQ = supabase.from('beyond_12_hours').select('review_status, report_type')
  if (!isElevated) countsQ = countsQ.eq('submitted_by', user.id)

  const [{ data: allRows, error: countsErr }, list] = await Promise.all([
    countsQ,
    listBeyond12(filters, isElevated ? {} : { submittedBy: user.id }),
  ])
  if (countsErr) throw new Error('Could not load Beyond 12 Hours reports.')

  const counts = { total: 0, pending: 0, acknowledged: 0, beyond_12: 0, unmanned: 0 }
  for (const r of (allRows ?? []) as any[]) {
    counts.total += 1
    if (r.review_status === 'pending') counts.pending += 1
    if (r.review_status === 'acknowledged') counts.acknowledged += 1
    if (r.report_type === 'beyond_12_hours') counts.beyond_12 += 1
    if (r.report_type === 'unmanned_post') counts.unmanned += 1
  }
  const records = list.rows

  return (
    <div className={cn(WIDE_PAGE, 'py-6 space-y-5')}>
      <div className="flex items-start justify-between gap-3 flex-wrap">
        <div>
          <h1 className="text-lg font-semibold text-gray-900">Beyond 12 Hours / Unmanned Post</h1>
          <p className="text-sm text-gray-500">{isAdminRole(roles) ? 'All submissions.' : isElevated ? 'Showing reports you filed and reports at your detachments and stores.' : 'Your submissions.'}</p>
        </div>
        {canSubmit && (
          <Link href={BEYOND_12_NEW_PATH}
            className="text-sm rounded-lg px-4 py-1.5 font-medium text-white bg-blue-600 hover:bg-blue-700">
            + New Report
          </Link>
        )}
      </div>

      {!canSubmit && (
        <p role="note" className="rounded-lg border border-blue-200 bg-blue-50 px-4 py-3 text-sm text-blue-900">{BEYOND_12_GUARD_MESSAGE}</p>
      )}

      <div className="grid grid-cols-2 md:grid-cols-5 gap-3">
        <StatCard label="Total" value={counts.total} />
        <StatCard label="Pending"      value={counts.pending}      tone="amber" />
        <StatCard label="Acknowledged" value={counts.acknowledged} tone="green" />
        <StatCard label="Beyond 12hrs" value={counts.beyond_12} />
        <StatCard label="Unmanned"     value={counts.unmanned}     tone="red" />
      </div>

      <form method="get" className="bg-white border border-gray-200 rounded-lg px-4 py-3 flex flex-wrap items-end gap-3 text-sm">
        <label>
          <div className="text-xs uppercase text-gray-500">Status</div>
          <select name="status" defaultValue={filters.status} className="mt-1 rounded border-gray-300 text-sm">
            <option value="pending">Pending</option>
            <option value="acknowledged">Acknowledged</option>
            <option value="all">All</option>
          </select>
        </label>
        <label>
          <div className="text-xs uppercase text-gray-500">Type</div>
          <select name="type" defaultValue={filters.type} className="mt-1 rounded border-gray-300 text-sm">
            <option value="all">All</option>
            <option value="beyond_12_hours">Beyond 12 Hours</option>
            <option value="unmanned_post">Unmanned Post</option>
          </select>
        </label>
        <label>
          <div className="text-xs uppercase text-gray-500">Stage</div>
          <select name="stage" defaultValue={filters.stage} className="mt-1 rounded border-gray-300 text-sm">
            <option value="all">All</option>
            <option value="initial">Initial</option>
            <option value="final">Final</option>
          </select>
        </label>
        <label>
          <div className="text-xs uppercase text-gray-500">Waiting for</div>
          <select name="awaiting" defaultValue={filters.awaiting} className="mt-1 rounded border-gray-300 text-sm">
            <option value="none">Anyone</option>
            <option value="deployment">Post Deployment</option>
            <option value="manhour">Manhour</option>
            <option value="any">Either department</option>
          </select>
        </label>
        <button type="submit" className="text-sm px-3 py-1.5 rounded text-white bg-blue-600 hover:bg-blue-700">Apply</button>
      </form>

      {records.length === 0 ? (
        <div className="bg-white border border-gray-200 rounded-lg px-4 py-3 text-sm text-gray-500">No records match.</div>
      ) : (
        <div className="bg-white border border-gray-200 rounded-lg overflow-x-auto">
          <table className="w-full text-sm">
            <thead className="text-xs uppercase text-gray-500 text-left">
              <tr>
                <th className="px-4 py-2 font-medium">Guard</th>
                <th className="px-4 py-2 font-medium">Detachment</th>
                <th className="px-4 py-2 font-medium">Type</th>
                <th className="px-4 py-2 font-medium">Stage</th>
                <th className="px-4 py-2 font-medium">Post Deployment</th>
                <th className="px-4 py-2 font-medium">Manhour</th>
                <th className="px-4 py-2 font-medium">Date</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-gray-100">
              {records.map((rec) => (
                <tr key={rec.id} className="hover:bg-gray-50">
                  <td className="px-4 py-2.5">
                    <Link href={`${BEYOND_12_LIST_PATH}/${rec.id}`} className="font-medium text-gray-900 hover:underline">{rec.guardName ?? '—'}</Link>
                  </td>
                  <td className="px-4 py-2.5 text-gray-600">{rec.detachmentName ?? '—'}</td>
                  <td className="px-4 py-2.5 text-gray-600">{rec.report_type === 'unmanned_post' ? 'Unmanned Post' : 'Beyond 12 Hours'}</td>
                  <td className="px-4 py-2.5">
                    {rec.filed_via === 'guard' ? <span className="text-gray-500">Old guard report</span>
                      : rec.review_status === 'acknowledged' ? <ReportStatusBadge value="acknowledged" />
                      : <span className={rec.stage === 'final' ? 'text-green-700' : 'text-amber-700'}>{rec.stage === 'final' ? 'Final' : 'Initial'}</span>}
                  </td>
                  <td className="px-4 py-2.5 text-gray-600">{ackCell(rec, rec.deployment_ack_at)}</td>
                  <td className="px-4 py-2.5 text-gray-600">{ackCell(rec, rec.manhour_ack_at)}</td>
                  <td className="px-4 py-2.5 text-gray-600">{rec.incident_date}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {list.truncated && (
        <p role="note" className="text-xs text-gray-500">
          Showing the newest {BEYOND_12_LIST_LIMIT} reports. Use the filters above to narrow the list and see older ones.
        </p>
      )}
    </div>
  )
}

function StatCard({ label, value, tone }: { label: string; value: number; tone?: 'amber' | 'green' | 'red' }) {
  const toneCls = tone === 'amber' ? 'text-amber-700' : tone === 'green' ? 'text-green-700' : tone === 'red' ? 'text-red-700' : 'text-gray-900'
  return (
    <div className="bg-white border border-gray-200 rounded-lg px-4 py-3">
      <div className="text-xs uppercase text-gray-500 tracking-wide">{label}</div>
      <div className={`text-2xl font-bold ${toneCls}`}>{value}</div>
    </div>
  )
}
