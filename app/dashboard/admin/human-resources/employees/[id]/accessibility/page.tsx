import { cn } from '@/lib/utils'
import { WIDE_PAGE } from '@/lib/ui/page-width'
import Link from 'next/link'
import { notFound } from 'next/navigation'
import { createClient } from '@/lib/supabase/server'
import { requireAdmin } from '@/lib/auth'
import { employeeNameForTitle } from '@/lib/page-titles'
import { TAP_MD } from '@/lib/ui/tap-target'
import { BreadcrumbName } from '@/components/nav/breadcrumbs/BreadcrumbContext'

export async function generateMetadata({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params
  const name = await employeeNameForTitle(id)
  return { title: name ? `Accessibility — ${name}` : 'Employee Accessibility' }
}


type Report = {
  id: string
  submitted_at: string
  had_changes: boolean
  changed_fields: string[] | null
}

function fmt(iso: string): string {
  const d = new Date(iso)
  return `${d.toLocaleDateString(undefined, { year: 'numeric', month: 'long', day: 'numeric', timeZone: 'Asia/Manila' })} ${d.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit', timeZone: 'Asia/Manila' })}`
}

function humanField(k: string): string {
  return k.replace(/_/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase())
}

export default async function EmployeeAccessibilityHistoryPage({
  params,
}: {
  params: Promise<{ id: string }>
}) {
  await requireAdmin()
  const { id } = await params
  const supabase = await createClient()

  const { data: employee } = await supabase
    .from('employees')
    .select('id, full_name, guard_code')
    .eq('id', id)
    .maybeSingle<{ id: string; full_name: string | null; guard_code: string | null }>()
  if (!employee) notFound()

  const { data: rows } = await supabase
    .from('accessibility_reports')
    .select('id, submitted_at, had_changes, changed_fields')
    .eq('employee_id', id)
    .order('submitted_at', { ascending: false })

  const reports = (rows ?? []) as Report[]

  return (
    <div className={cn(WIDE_PAGE, 'py-6')}>
      <BreadcrumbName value={id} label={employee.full_name} />

      <h1 className="text-xl font-bold text-gray-900 mb-1">Accessibility Report History</h1>
      <p className="text-sm text-gray-500 mb-6">
        {employee.full_name ?? 'Employee'}
        {employee.guard_code ? ` · Guard Code ${employee.guard_code}` : ''}
      </p>

      {reports.length === 0 ? (
        <div className="bg-white rounded-xl border border-gray-200 p-6 text-center text-sm text-gray-400">
          No Accessibility Reports submitted yet.
        </div>
      ) : (
        <div className="bg-white rounded-xl border border-gray-200 overflow-hidden">
          <table className="w-full text-sm">
            <thead className="bg-gray-50 text-xs uppercase tracking-wider text-gray-500">
              <tr>
                <th className="text-left px-4 py-2 font-semibold">Submitted</th>
                <th className="text-left px-4 py-2 font-semibold">Status</th>
                <th className="text-left px-4 py-2 font-semibold">Changed fields</th>
                <th className="text-left px-4 py-2 font-semibold w-24">View</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-gray-100">
              {reports.map((r) => (
                <tr key={r.id} className="align-top">
                  <td className="px-4 py-3 text-gray-700 whitespace-nowrap">{fmt(r.submitted_at)}</td>
                  <td className="px-4 py-3">
                    <span className={`text-xs font-medium px-2 py-0.5 rounded-full ${
                      r.had_changes ? 'bg-blue-50 text-blue-700' : 'bg-gray-50 text-gray-500'
                    }`}>
                      {r.had_changes ? 'Confirmed Changes' : 'No Changes'}
                    </span>
                  </td>
                  <td className="px-4 py-3 text-xs text-gray-500">
                    {r.changed_fields && r.changed_fields.length > 0
                      ? r.changed_fields.map(humanField).join(', ')
                      : '—'}
                  </td>
                  <td className="px-4 py-3">
                    <Link
                      href={`/dashboard/admin/deployment/accessibility/${r.id}`}
                      className={cn(TAP_MD, 'inline-flex items-center text-xs text-blue-600 hover:underline')}
                    >
                      View →
                    </Link>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  )
}
