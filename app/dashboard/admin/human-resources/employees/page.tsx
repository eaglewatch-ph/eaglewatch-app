import Link from 'next/link'
import { createClient } from '@/lib/supabase/server'
import { createAdminClient } from '@/lib/supabase/admin'
import { requireAdmin } from '@/lib/auth'
import { STATUS_GROUPS, STATUS_LABELS } from '@/lib/employees'
import type { EmployeeStatus } from '@/types/master-lists'
import { cn } from '@/lib/utils'
import { TAP_MD, TAP_ICON_MD, TAP_SELECT_MD } from '@/lib/ui/tap-target'

export const metadata = { title: 'Employees' }


export default async function EmployeesPage() {
  await requireAdmin()
  const supabase = await createClient()

  // Status counts + detachment options are independent — fetch in parallel.
  const [{ data: countRows }, { data: officeCountRows }, { data: detOptions }] = await Promise.all([
    // Service-role client: get_employee_status_counts is SECURITY DEFINER, gates
    // only on is_active_user() (any ACTIVE account, including a guard) and no
    // longer carries the `authenticated` grant. requireAdmin() above is the
    // authorization. The RPC always returned org-wide totals — nothing was
    // RLS-scoped to the caller, so no rows change.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (createAdminClient() as any).rpc('get_employee_status_counts'),
    // The other cohort, for the Office staff entry point below. A second call
    // rather than one unsplit total: every count on this page is the FIELD
    // workforce, and folding head office into them is exactly what the old
    // hard filter existed to prevent. 13 rows — the call is trivial.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (createAdminClient() as any).rpc('get_employee_status_counts', { p_cohort: 'office' }),
    // Detachments for the filter dropdown in the Actions panel
    supabase.from('detachments').select('id, name').order('name'),
  ])

  const officeTotal = ((officeCountRows ?? []) as Array<{ total: number }>)
    .reduce((sum, r) => sum + Number(r.total), 0)

  const counts = new Map<string, number>()
  const nonConfirmingCounts = new Map<string, number>()
  for (const r of (countRows ?? []) as Array<{ status: string; total: number; non_confirming: number }>) {
    counts.set(r.status, r.total)
    if (r.non_confirming > 0) nonConfirmingCounts.set(r.status, r.non_confirming)
  }

  return (
    <div className="p-6">
      {/* Page header with quick search */}
      <div className="flex items-center justify-between mb-6 gap-4">
        <h1 className="text-2xl font-bold text-gray-900">Employees</h1>
        <form method="get" action="/dashboard/admin/human-resources/employees/list"
          className="relative w-72 max-w-full">
          <input
            name="q"
            type="text"
            placeholder="Search employee by name"
            className={cn(TAP_MD, 'w-full pl-3 pr-10 py-2 text-base md:text-sm border border-gray-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-blue-400')}
          />
          <button type="submit" aria-label="Search"
            className={cn(TAP_ICON_MD, 'absolute right-2 top-1/2 -translate-y-1/2 flex items-center justify-center text-gray-500 hover:text-gray-700')}>
            <svg className="h-4 w-4" fill="none" stroke="currentColor" strokeWidth={2} viewBox="0 0 24 24">
              <path strokeLinecap="round" strokeLinejoin="round" d="M21 21l-4.35-4.35M10.5 18a7.5 7.5 0 100-15 7.5 7.5 0 000 15z" />
            </svg>
          </button>
        </form>
      </div>

      <div className="grid grid-cols-1 lg:grid-cols-3 gap-6">
        {/* Left panel: Current Guard Count */}
        <div className="lg:col-span-2 bg-white rounded-xl border border-gray-200 overflow-hidden">
          <div className="px-4 py-2.5 bg-gray-50 border-b border-gray-200 flex items-center gap-2">
            <span className="inline-block h-3.5 w-3.5 bg-gray-400/70 rounded-sm" aria-hidden />
            <p className="text-sm font-semibold text-gray-800">Current Guard Count</p>
          </div>
          <div className="divide-y divide-gray-100">
            {STATUS_GROUPS.map((group) => (
              <div key={group.title} className="px-4 py-3">
                <p className="text-xs font-bold text-gray-700 uppercase tracking-wide mb-2">{group.title}</p>
                {group.subgroups.map((sub, i) => (
                  <div key={i} className="mb-3 last:mb-0">
                    {sub.label && (
                      <p className="text-xs font-semibold text-gray-600 mb-1">{sub.label}</p>
                    )}
                    <div className="divide-y divide-gray-100 border border-gray-100 rounded">
                      {sub.statuses.map((status) => {
                        const count = counts.get(status) ?? 0
                        const nc = nonConfirmingCounts.get(status) ?? 0
                        return (
                          <div key={status} className="flex items-center text-sm px-3 py-1.5">
                            <span className="tabular-nums text-gray-900 font-medium w-14 text-right mr-3">
                              {count.toLocaleString()}
                            </span>
                            <Link
                              href={`/dashboard/admin/human-resources/employees/list?status=${status}`}
                              className={cn(TAP_MD, 'inline-flex items-center text-blue-600 hover:underline flex-1')}
                            >
                              {STATUS_LABELS[status]}
                            </Link>
                            {nc > 0 && (
                              <Link
                                href={`/dashboard/admin/human-resources/employees/list?status=${status}&nc=1`}
                                className={cn(TAP_MD, 'inline-flex items-center ml-2 text-xs text-blue-600 hover:underline')}
                              >
                                {nc} Non-Confirming
                              </Link>
                            )}
                          </div>
                        )
                      })}
                    </div>
                  </div>
                ))}
              </div>
            ))}
          </div>
        </div>

        {/* Right panel: Actions */}
        <div>
          <div className="bg-white rounded-xl border border-gray-200 overflow-hidden">
            <div className="px-4 py-2.5 bg-gray-50 border-b border-gray-200 flex items-center gap-2">
              <span className="inline-block h-3.5 w-3.5 bg-gray-400/70 rounded-sm" aria-hidden />
              <p className="text-sm font-semibold text-gray-800">Action</p>
            </div>
            <div className="p-4 space-y-3">
              <div className="flex gap-2 flex-wrap">
                <Link href="/dashboard/admin/human-resources/employees/new"
                  className={cn(TAP_MD, 'inline-flex items-center justify-center gap-1 px-4 py-2 bg-blue-600 text-white text-sm font-semibold rounded-md hover:bg-blue-700')}>
                  + Add Employee
                </Link>
                <Link href="/dashboard/admin/human-resources/employees/list"
                  className={cn(TAP_MD, 'inline-flex items-center justify-center gap-1 px-4 py-2 bg-indigo-600 text-white text-sm font-semibold rounded-md hover:bg-indigo-700')}>
                  All Employees
                </Link>
                {/* The other cohort. Head-office records used to be filtered
                    out of this masterlist entirely, so this is the only way
                    into them from HR. Hidden when there are none. */}
                {officeTotal > 0 && (
                  <Link href="/dashboard/admin/human-resources/employees/list?cohort=office"
                    className={cn(TAP_MD, 'inline-flex items-center justify-center gap-1 px-4 py-2 border border-indigo-300 bg-indigo-50 text-indigo-800 text-sm font-medium rounded-md hover:bg-indigo-100')}>
                    Office Staff
                    <span className="tabular-nums text-xs font-semibold">({officeTotal})</span>
                  </Link>
                )}
                <a href="/api/export/employees"
                  className={cn(TAP_MD, 'inline-flex items-center justify-center gap-1 px-4 py-2 border border-gray-300 bg-white text-gray-700 text-sm font-medium rounded-md hover:bg-gray-50')}>
                  Export Employees to Excel
                </a>
              </div>

              <form method="get" action="/dashboard/admin/human-resources/employees/list" className="space-y-3">
                <div>
                  <label className="block text-xs font-medium text-gray-600 mb-1">Detachment</label>
                  <select name="det" defaultValue=""
                    className={cn(TAP_SELECT_MD, 'w-full border border-gray-300 rounded-md px-3 py-2 text-base md:text-sm bg-white')}>
                    <option value="">All Detachments</option>
                    {(detOptions ?? []).map((d) => (
                      <option key={d.id} value={d.id}>{d.name}</option>
                    ))}
                  </select>
                </div>

                <div>
                  <label className="block text-xs font-medium text-gray-600 mb-1">Guard Code</label>
                  <input name="code" type="text" defaultValue=""
                    placeholder="e.g. 14010"
                    className={cn(TAP_MD, 'w-full border border-gray-300 rounded-md px-3 py-2 text-base md:text-sm')} />
                </div>

                <div>
                  <label className="block text-xs font-medium text-gray-600 mb-1">Status</label>
                  <select name="status" defaultValue=""
                    className={cn(TAP_SELECT_MD, 'w-full border border-gray-300 rounded-md px-3 py-2 text-base md:text-sm bg-white')}>
                    <option value="">All Statuses</option>
                    {(Object.keys(STATUS_LABELS) as EmployeeStatus[]).map((s) => (
                      <option key={s} value={s}>{STATUS_LABELS[s]}</option>
                    ))}
                  </select>
                </div>

                <div className="flex gap-2">
                  <input name="q" type="text" defaultValue=""
                    placeholder="Search by name"
                    className={cn(TAP_MD, 'flex-1 border border-gray-300 rounded-md px-3 py-2 text-base md:text-sm')} />
                  <button type="submit"
                    className={cn(TAP_MD, 'px-4 py-2 bg-green-600 text-white text-sm font-semibold rounded-md hover:bg-green-700')}>
                    Search
                  </button>
                </div>
              </form>
            </div>
          </div>
        </div>
      </div>

    </div>
  )
}
