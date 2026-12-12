// app/dashboard/admin/human-resources/employees/[id]/offenses/OffensesTab.tsx
import Link from 'next/link'
import RecordTabShell from '../_shared/RecordTabShell'
import type { EmployeeOffenseRow } from './queries'
import OffenseForm from './OffenseForm'
import DeleteOffenseButton from './DeleteOffenseButton'
import { cn } from '@/lib/utils'
import { TAP_MD } from '@/lib/ui/tap-target'

function fmt(d: string | null): string {
  if (!d) return '—'
  return new Date(d + 'T12:00:00Z').toLocaleDateString('en-PH', {
    month: 'short',
    day: 'numeric',
    year: 'numeric',
    timeZone: 'UTC',
  })
}

function OffensesTable({
  rows,
  employeeId,
  canEdit,
  tabParam,
}: {
  rows: EmployeeOffenseRow[]
  employeeId: string
  canEdit: boolean
  tabParam: string
}) {
  if (rows.length === 0) {
    return <p className="text-sm text-gray-500">No offenses on record.</p>
  }
  return (
    <div className="overflow-x-auto">
      <table className="w-full text-sm">
        <thead>
          <tr className="border-b border-gray-200">
            <th className="text-left px-3 py-2 text-xs font-semibold text-gray-500 uppercase whitespace-nowrap">Date Reported</th>
            <th className="text-left px-3 py-2 text-xs font-semibold text-gray-500 uppercase">Offense / Violation</th>
            <th className="text-left px-3 py-2 text-xs font-semibold text-gray-500 uppercase">Detachment</th>
            <th className="text-left px-3 py-2 text-xs font-semibold text-gray-500 uppercase whitespace-nowrap">Date Served</th>
            <th className="text-left px-3 py-2 text-xs font-semibold text-gray-500 uppercase">Remarks</th>
            {canEdit && <th className="px-3 py-2" />}
          </tr>
        </thead>
        <tbody className="divide-y divide-gray-50">
          {rows.map((r) => (
            <tr key={r.id}>
              <td className="px-3 py-2 text-gray-700 whitespace-nowrap">{fmt(r.date_reported)}</td>
              <td className="px-3 py-2 text-gray-700">
                <span>{r.deviation}</span>
                {r.is_past_employment && (
                  <span className="ml-2 inline-flex items-center rounded-full bg-amber-100 px-2 py-0.5 text-[11px] font-medium text-amber-800">
                    Prior employment
                  </span>
                )}
              </td>
              <td className="px-3 py-2 text-gray-700">{r.detachment_name ?? '—'}</td>
              <td className="px-3 py-2 text-gray-700 whitespace-nowrap">{fmt(r.date_served)}</td>
              <td className="px-3 py-2 text-gray-500 text-xs">{r.remarks ?? '—'}</td>
              {canEdit && (
                <td className="px-3 py-2 whitespace-nowrap">
                  <span className="inline-flex items-center gap-3 text-xs">
                    <Link
                      href={`${tabParam}&edit=${r.id}`}
                      className={cn('inline-flex items-center text-blue-600 hover:underline', TAP_MD)}
                    >
                      Edit
                    </Link>
                    <DeleteOffenseButton employeeId={employeeId} id={r.id} />
                  </span>
                </td>
              )}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  )
}

function WarningsTable({
  rows,
  employeeId,
  canEdit,
  tabParam,
}: {
  rows: EmployeeOffenseRow[]
  employeeId: string
  canEdit: boolean
  tabParam: string
}) {
  if (rows.length === 0) {
    return <p className="text-sm text-gray-500">No warnings on record.</p>
  }
  return (
    <div className="overflow-x-auto">
      <table className="w-full text-sm">
        <thead>
          <tr className="border-b border-gray-200">
            <th className="text-left px-3 py-2 text-xs font-semibold text-gray-500 uppercase whitespace-nowrap">Date Reported</th>
            <th className="text-left px-3 py-2 text-xs font-semibold text-gray-500 uppercase">Warning</th>
            <th className="text-left px-3 py-2 text-xs font-semibold text-gray-500 uppercase">Detachment</th>
            <th className="text-left px-3 py-2 text-xs font-semibold text-gray-500 uppercase">Remarks</th>
            {canEdit && <th className="px-3 py-2" />}
          </tr>
        </thead>
        <tbody className="divide-y divide-gray-50">
          {rows.map((r) => (
            <tr key={r.id}>
              <td className="px-3 py-2 text-gray-700 whitespace-nowrap">{fmt(r.date_reported)}</td>
              <td className="px-3 py-2 text-gray-700">{r.deviation}</td>
              <td className="px-3 py-2 text-gray-700">{r.detachment_name ?? '—'}</td>
              <td className="px-3 py-2 text-gray-500 text-xs">{r.remarks ?? '—'}</td>
              {canEdit && (
                <td className="px-3 py-2 whitespace-nowrap">
                  <span className="inline-flex items-center gap-3 text-xs">
                    <Link
                      href={`${tabParam}&edit=${r.id}`}
                      className={cn('inline-flex items-center text-blue-600 hover:underline', TAP_MD)}
                    >
                      Edit
                    </Link>
                    <DeleteOffenseButton employeeId={employeeId} id={r.id} />
                  </span>
                </td>
              )}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  )
}

export default function OffensesTab({
  employeeId,
  rows,
  canEdit,
  showForm,
  editRow,
}: {
  employeeId: string
  rows: EmployeeOffenseRow[]
  canEdit: boolean
  showForm: boolean
  editRow: EmployeeOffenseRow | null
}) {
  const offenses = rows.filter((r) => r.kind === 'offense')
  const warnings = rows.filter((r) => r.kind === 'warning')

  // Base tab href for Edit links — must be a static string for RSC (no usePathname here).
  // Page renders this server-side; the tab param is always present when the panel loads.
  const tabParam = `?tab=offenses`

  const form =
    (showForm || editRow) && canEdit ? (
      <OffenseForm employeeId={employeeId} existing={editRow ?? null} />
    ) : undefined

  return (
    <RecordTabShell
      title="Offenses & Warnings"
      slug="offenses"
      count={rows.length}
      canEdit={canEdit}
      form={form}
    >
      {/* Offenses section */}
      <section>
        <h4 className="text-xs font-semibold text-gray-500 uppercase tracking-wide mb-2">
          Offenses ({offenses.length})
        </h4>
        <OffensesTable
          rows={offenses}
          employeeId={employeeId}
          canEdit={canEdit}
          tabParam={tabParam}
        />
      </section>

      {/* Warnings section */}
      <section className="mt-4">
        <h4 className="text-xs font-semibold text-gray-500 uppercase tracking-wide mb-2">
          Warnings ({warnings.length})
        </h4>
        <WarningsTable
          rows={warnings}
          employeeId={employeeId}
          canEdit={canEdit}
          tabParam={tabParam}
        />
      </section>
    </RecordTabShell>
  )
}
