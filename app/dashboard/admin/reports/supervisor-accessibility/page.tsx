// app/dashboard/admin/reports/supervisor-accessibility/page.tsx
//
// Read-only archive of the retired Supervisor Accessibility reports (owner 2026-11-11; feature retired 2026-11).
// No review actions, no "new report" link. Cmd-K only (paletteOnly row in the Management group), not a sidebar row.
// The reports/layout.tsx carries the 'reports-admin' gate; repeated here like the sibling Share Links page.
import Link from 'next/link'
import { requireAdminSection } from '@/lib/admin-rbac/require'
import { createClient } from '@/lib/supabase/server'
import { listAccessibilityReports, ACCESSIBILITY_LIST_LIMIT } from '@/lib/accessibility-archive/read'
import ReportStatusBadge from '@/components/reports/ReportStatusBadge'
import { PhtDateTime } from '@/components/datetime/PhtDateTime'
import { loadFailedText } from '@/lib/ui/failure-text'
import { WIDE_PAGE } from '@/lib/ui/page-width'
import { TAP_MD } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'

export const metadata = { title: 'Supervisor Accessibility (archive)' }

export const dynamic = 'force-dynamic'

const TYPE_LABEL = { single_post: 'Single post', detachment: 'Detachment' } as const
const BASE = '/dashboard/admin/reports/supervisor-accessibility'

export default async function SupervisorAccessibilityArchivePage() {
  await requireAdminSection('reports-admin')
  const supabase = await createClient()
  const { rows, error } = await listAccessibilityReports(supabase)

  return (
    <div className={cn(WIDE_PAGE, 'py-6 space-y-4')}>
      <div>
        <h1 className="text-2xl font-bold text-gray-900">Supervisor Accessibility reports (retired 2026-11)</h1>
        <p className="text-sm text-gray-500 mt-0.5">Read-only archive.</p>
      </div>

      {error ? (
        <div role="alert" className="rounded-lg border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-900">
          {loadFailedText('the archived reports')}
        </div>
      ) : rows.length === 0 ? (
        <p className="text-sm text-gray-500">No archived reports.</p>
      ) : (
        <>
          {rows.length >= ACCESSIBILITY_LIST_LIMIT && (
            <p className="text-xs text-gray-500">Showing the newest {ACCESSIBILITY_LIST_LIMIT} reports.</p>
          )}
          <div className="overflow-x-auto rounded-xl border border-gray-200 bg-white">
            <table className="w-full text-sm">
              <thead>
                <tr className="border-b border-gray-200 text-left text-xs font-medium text-gray-500">
                  <th className="px-4 py-2">Date</th>
                  <th className="px-4 py-2">Type</th>
                  <th className="px-4 py-2">Store</th>
                  <th className="px-4 py-2">SA</th>
                  <th className="px-4 py-2">Rating</th>
                  <th className="px-4 py-2">Status</th>
                </tr>
              </thead>
              <tbody>
                {rows.map((r) => (
                  <tr key={r.id} className="border-b border-gray-100 last:border-0 hover:bg-gray-50">
                    <td className="px-4 py-2">
                      <Link href={`${BASE}/${r.id}`} className={cn('inline-flex items-center md:inline text-blue-700 hover:underline', TAP_MD)}>
                        <PhtDateTime value={r.createdAt} preset="medium" />
                      </Link>
                    </td>
                    <td className="px-4 py-2 text-gray-700">{TYPE_LABEL[r.reportType]}</td>
                    <td className="px-4 py-2 text-gray-900">{r.storeName ?? '—'}</td>
                    <td className="px-4 py-2 text-gray-700">{r.saName ?? '—'}</td>
                    <td className="px-4 py-2 text-gray-700">{r.overallRating != null ? `${r.overallRating} / 10` : '—'}</td>
                    <td className="px-4 py-2"><ReportStatusBadge value={r.reviewStatus} /></td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </>
      )}
    </div>
  )
}
