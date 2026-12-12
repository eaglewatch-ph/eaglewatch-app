// app/dashboard/admin/reports/supervisor-accessibility/[id]/page.tsx
//
// One archived Supervisor Accessibility report, display only (no review form, no actions). Covers both report types
// (single post / detachment): they share one table and one shape.
import Link from 'next/link'
import { notFound } from 'next/navigation'
import { requireAdminSection } from '@/lib/admin-rbac/require'
import { createClient } from '@/lib/supabase/server'
import { getAccessibilityReport, type AccessibilityDetail } from '@/lib/accessibility-archive/read'
import ReportStatusBadge from '@/components/reports/ReportStatusBadge'
import { BreadcrumbName } from '@/components/nav/breadcrumbs/BreadcrumbContext'
import { PhtDateTime } from '@/components/datetime/PhtDateTime'
import { loadFailedText } from '@/lib/ui/failure-text'
import { DETAIL_PAGE } from '@/lib/ui/page-width'
import { TAP_ALWAYS } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'

export const metadata = { title: 'Accessibility Report (archive)' }

export const dynamic = 'force-dynamic'

const BASE = '/dashboard/admin/reports/supervisor-accessibility'
const TYPE_LABEL = { single_post: 'Single post', detachment: 'Detachment' } as const

function TextCard({ title, body }: { title: string; body: string | null }) {
  if (!body) return null
  return (
    <div className="bg-white rounded-xl border border-gray-200 p-5">
      <p className="text-xs font-medium text-gray-500">{title}</p>
      <p className="text-sm text-gray-900 mt-1 whitespace-pre-wrap">{body}</p>
    </div>
  )
}

export default async function SupervisorAccessibilityArchiveDetailPage({ params }: { params: Promise<{ id: string }> }) {
  await requireAdminSection('reports-admin')
  const { id } = await params
  const supabase = await createClient()

  let rec: AccessibilityDetail | null
  try {
    rec = await getAccessibilityReport(supabase, id)
  } catch {
    // The reader already logged a constant message; a failed read is not a 404.
    return (
      <div className={cn(DETAIL_PAGE, 'py-6')}>
        <div role="alert" className="rounded-lg border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-900">
          {loadFailedText('this report')}
        </div>
      </div>
    )
  }
  if (!rec) notFound()

  return (
    <div className={cn(DETAIL_PAGE, 'py-6 space-y-6')}>
      <BreadcrumbName value={id} label={rec.storeName} />
      <Link href={BASE} className={cn('inline-flex items-center text-sm text-slate-500 hover:text-slate-800', TAP_ALWAYS)}>← Supervisor Accessibility (archive)</Link>
      <div className="flex items-center justify-between">
        <div>
          <h1 className="text-xl font-bold text-gray-900">Accessibility Report — {TYPE_LABEL[rec.reportType]}</h1>
          <p className="text-sm text-gray-500 mt-0.5">
            <PhtDateTime value={rec.createdAt} preset="medium" />
          </p>
        </div>
        <ReportStatusBadge value={rec.reviewStatus} />
      </div>

      <dl className="grid grid-cols-1 sm:grid-cols-2 gap-4 text-sm bg-white rounded-xl border border-gray-200 p-5">
        <div><dt className="text-xs text-gray-500">SA</dt><dd className="text-sm text-gray-900">{rec.saName ?? '—'}</dd></div>
        <div><dt className="text-xs text-gray-500">Store</dt><dd className="text-sm text-gray-900">{rec.storeName ?? '—'}</dd></div>
        <div>
          <dt className="text-xs text-gray-500">Overall Rating</dt>
          <dd className="text-sm text-gray-900">{rec.overallRating != null ? `${rec.overallRating} / 10` : '—'}</dd>
        </div>
      </dl>

      <div className="bg-white rounded-xl border border-gray-200 p-5">
        <p className="text-xs font-medium text-gray-500 mb-3">Accessibility Checklist</p>
        <table className="w-full text-sm">
          <thead>
            <tr className="border-b border-gray-200">
              <th className="text-left py-2 font-medium text-gray-600">Item</th>
              <th className="text-center py-2 font-medium text-gray-600">Present</th>
              <th className="text-center py-2 font-medium text-gray-600">Compliant</th>
            </tr>
          </thead>
          <tbody>
            {rec.checklist.map((c) => (
              <tr key={c.key} className="border-b border-gray-100">
                <td className="py-2 text-gray-700">{c.label}</td>
                <td className="py-2 text-center">{c.present ? '✓' : '—'}</td>
                <td className="py-2 text-center">{c.compliant ? '✓' : '—'}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      <TextCard title="Observations" body={rec.observations} />
      <TextCard title="Recommendations" body={rec.recommendations} />

      {rec.photoUrl && (
        <div className="bg-white rounded-xl border border-gray-200 p-5">
          <p className="text-xs font-medium text-gray-500 mb-2">Photo</p>
          <a href={rec.photoUrl} target="_blank" rel="noopener noreferrer" className={cn('inline-flex items-center text-sm text-blue-700 hover:underline', TAP_ALWAYS)}>
            Open photo
          </a>
        </div>
      )}

      <TextCard title="Reviewer Notes" body={rec.reviewerNotes} />
    </div>
  )
}
