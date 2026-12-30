// app/dashboard/admin/deployment/expiring-files/training/RecertExpiryView.tsx
// Async Server Component — renders expiring/overdue re-certifications as a
// first-class "training" slot alongside the document-expiry tabs on the
// Expiring Files admin page. No 'use client'.
import Link from 'next/link'
import { loadRefresherDueRows } from '@/lib/training/recert-admin'
import { LoadFailedAlert } from '@/components/ui/load-failed-alert'
import { isNextRedirect } from '@/lib/offline/queue-handlers'
import { StatePill } from '@/app/dashboard/admin/training/refreshers/refresher-lens-config'
import { TAP_MD } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'
import type { TrainingAudience } from '@/lib/training/dashboard-state'

// The "Expiring training" tab mirrors the document tab's default "Expiring
// (expired + ≤90d)" framing — it shows the ACTIONABLE set (overdue + due-soon,
// exactly the set the tab badge counts), not up-to-date certs. loadRefresherDueRows
// returns all three states sorted overdue → due_soon → up_to_date, so filtering to
// the first two also bounds the row count; the full paginated roster lives in the
// Refreshers lens, cross-linked below.
const EXPIRING_STATES = new Set(['overdue', 'due_soon'])

// Date-only, PHT, hydration-safe (explicit timeZone; NOT the +T12:00:00Z
// trick, which yields "Invalid Date" on a full timestamp — PR1 gotcha).
function fmtDate(d: string | null): string {
  return d
    ? new Date(d).toLocaleDateString('en-PH', {
        year: 'numeric',
        month: 'short',
        day: 'numeric',
        timeZone: 'Asia/Manila',
      })
    : '—'
}

export default async function RecertExpiryView({
  detachmentId,
  employeeId,
  audience = 'guards',
}: {
  detachmentId?: string
  employeeId?: string
  audience?: TrainingAudience
}) {
  // A failed read is said here, so it does not take the whole Expiring Files page down.
  const allRows = await loadRefresherDueRows({ detachmentId: detachmentId ?? null, audience }).catch((error: unknown) => {
    if (isNextRedirect(error)) throw error
    console.error('[expiring-training] the certifications did not load', { error })
    return null
  })
  if (!allRows) return <LoadFailedAlert what="the expiring training" />
  // The loader has no per-employee option, so the cross-tab guard filter is
  // applied to the rows it returns — no extra query.
  const scoped = employeeId ? allRows.filter((r) => r.employeeId === employeeId) : allRows
  const rows = scoped.filter((r) => EXPIRING_STATES.has(r.recertState))

  // Carry the active detachment over to the Refreshers lens (its ?det= param) so
  // site context survives the cross-link — same enrichment the reciprocal PR6c link uses.
  const lensHref = audience === 'office' ? '/dashboard/admin/training/refreshers?audience=office' : detachmentId
    ? `/dashboard/admin/training/refreshers?det=${detachmentId}`
    : '/dashboard/admin/training/refreshers'

  return (
    <div className="space-y-3">
      <nav className="flex gap-2" aria-label="Training audience">
        {(['guards', 'office'] as const).map((value) => (
          <Link
            key={value}
            href={`/dashboard/admin/deployment/expiring-files?tab=training${value === 'office' ? '&audience=office' : ''}`}
            aria-current={audience === value ? 'page' : undefined}
            className={cn(TAP_MD, 'inline-flex items-center rounded-md border px-3 py-2 text-sm', audience === value ? 'border-indigo-600 bg-indigo-50 font-semibold text-indigo-700' : 'text-slate-600 hover:bg-slate-50')}
          >
            {value === 'office' ? 'Office staff' : 'Guards'}
          </Link>
        ))}
      </nav>
      <div className="flex flex-wrap items-start justify-between gap-2">
        <p className="max-w-2xl text-sm text-gray-600">
          Recurring training re-certifications that are overdue or coming due
          for {audience === 'office' ? 'head-office staff' : employeeId ? 'this guard' : detachmentId ? 'this detachment' : 'the active workforce'}.
          {audience === 'office' ? 'Office staff' : 'Guards'} must re-certify their assigned modules within the cadence set
          by the module, client, or site.
        </p>
        <Link
          href={lensHref}
          className={cn(TAP_MD, 'inline-flex flex-shrink-0 items-center gap-1.5 rounded-md border px-3 py-1.5 text-sm font-medium text-slate-700 hover:bg-slate-50')}
        >
          Full refreshers lens →
        </Link>
      </div>

      {rows.length > 0 && (
        <p className="text-sm text-gray-600">
          <span className="font-semibold text-gray-900">{rows.length.toLocaleString('en-PH')}</span>{' '}
          {rows.length === 1 ? 'certification' : 'certifications'} expiring
        </p>
      )}

      {rows.length === 0 ? (
        <p className="rounded-md border border-dashed border-gray-200 bg-gray-50 px-3 py-4 text-sm text-gray-500">
          No re-certifications are due for{' '}
          {audience === 'office' ? 'head-office staff' : employeeId ? 'this guard' : detachmentId ? 'this detachment' : 'the active workforce'}.
        </p>
      ) : (
        <div className="overflow-x-auto rounded-lg border border-gray-200">
          <table className="min-w-full divide-y divide-gray-200 text-sm">
            <thead className="bg-gray-50 text-gray-600">
              <tr>
                <th className="px-3 py-2 text-left font-medium">{audience === 'office' ? 'Office staff' : 'Guard'}</th>
                <th className="px-3 py-2 text-left font-medium">Module</th>
                <th className="px-3 py-2 text-left font-medium">{audience === 'office' ? 'Position' : 'Detachment'}</th>
                <th className="px-3 py-2 text-left font-medium">Last certified</th>
                <th className="px-3 py-2 text-left font-medium">Next due</th>
                <th className="px-3 py-2 text-left font-medium">State</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-gray-100">
              {rows.map((r) => (
                <tr key={r.completionId}>
                  {/* Guard — name link + guard code */}
                  <td className="px-3 py-2">
                    <div className="min-w-[180px]">
                      <Link
                        href={`/dashboard/admin/human-resources/employees/${r.employeeId}`}
                        className={cn(TAP_MD, 'inline-flex items-center font-medium text-blue-700 hover:underline')}
                      >
                        {r.fullName}
                      </Link>
                      <div className="font-mono text-xs text-slate-500">
                        {r.guardCode ?? '—'}
                      </div>
                    </div>
                  </td>

                  {/* Module */}
                  <td className="px-3 py-2 text-slate-700">{r.moduleTitle}</td>

                  {/* Detachment */}
                  <td className="px-3 py-2 text-slate-700">
                    {(audience === 'office' ? r.position : r.detachmentName) ?? '—'}
                  </td>

                  {/* Last certified */}
                  <td className="px-3 py-2 tabular-nums text-slate-600">
                    {fmtDate(r.completedAt)}
                  </td>

                  {/* Next due — date + cadence-source chip when overridden */}
                  <td className="px-3 py-2 tabular-nums text-slate-600">
                    <span className="inline-flex items-center gap-1">
                      {fmtDate(r.dueAt)}
                      {r.cadenceSource && r.cadenceSource !== 'module' && (
                        <span className="ml-1 rounded bg-indigo-50 px-1 text-[10px] text-indigo-600">
                          {r.cadenceSource === 'client' ? 'client' : 'site'}
                        </span>
                      )}
                    </span>
                  </td>

                  {/* State pill */}
                  <td className="px-3 py-2">
                    <StatePill state={r.recertState} />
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
