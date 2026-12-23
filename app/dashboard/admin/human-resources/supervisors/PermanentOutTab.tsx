// Server component — record of permanent-out (Tier IV) supervisors / SAs.
// The reads and their rules live in lib/employees/permanent-out.ts, shared with the CSV export.
import Link from 'next/link'
import { createClient } from '@/lib/supabase/server'
import ExportCsvButton from '@/components/admin/queue-page/ExportCsvButton'
import EmployeeStatusPill from '@/components/status/EmployeeStatusPill'
import { PhtDate } from '@/components/datetime/PhtDate'
import PermanentOutFilterBar from './PermanentOutFilterBar'
import { formatAllowance } from '@/lib/allowance/format'
import {
  filterAndSortPermanentOut, formatPostRate, loadPermanentOut, pagePermanentOut, parsePermanentOutQuery, type PermanentOutRow,
} from '@/lib/employees/permanent-out'
import { cn } from '@/lib/utils'
import { TAP_MD } from '@/lib/ui/tap-target'
import { loadFailedText } from '@/lib/ui/failure-text'

function LoadFailed() {
  return (
    <div role="alert" className="rounded-lg border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-900">
      {loadFailedText('the permanent-out record')}
    </div>
  )
}

export default async function PermanentOutTab({ page, q, status, sort }: {
  page: number
  q?: string
  status?: string
  sort?: string
}) {
  const query = parsePermanentOutQuery({ q, status, sort })
  let all: PermanentOutRow[]
  try {
    all = await loadPermanentOut(await createClient())
  } catch (error) {
    console.error('[permanent-out] could not read the record', { error })
    return <LoadFailed />
  }
  const matched = filterAndSortPermanentOut(all, query)
  const { rows, pages, safePage } = pagePermanentOut(matched, page)

  return (
    <div className="mt-3">
      <div className="flex flex-wrap items-end justify-between gap-x-3">
        <PermanentOutFilterBar />
        <div className="mb-3">
          <ExportCsvButton exportPath="/dashboard/admin/human-resources/supervisors/export-permanent-out" />
        </div>
      </div>
      <p className="mb-2 text-sm text-muted-foreground">
        {matched.length.toLocaleString('en-PH')} {matched.length === 1 ? 'person' : 'people'}
      </p>
      <div className="bg-card rounded-xl border shadow-sm overflow-hidden">
        <div className="overflow-auto overscroll-contain max-h-[calc(100dvh-220px)]">
          <table className="w-full text-sm">
            <thead className="text-xs uppercase tracking-wide text-muted-foreground">
              <tr>
                <th className="sticky top-0 z-30 bg-muted border-b text-left px-3 py-2 font-semibold">Person</th>
                <th className="sticky top-0 z-30 bg-muted border-b text-left px-3 py-2 font-semibold whitespace-nowrap">Status</th>
                <th className="sticky top-0 z-30 bg-muted border-b text-left px-3 py-2 font-semibold whitespace-nowrap">Last Detachment</th>
                <th className="sticky top-0 z-30 bg-muted border-b text-left px-3 py-2 font-semibold whitespace-nowrap">Position</th>
                <th className="sticky top-0 z-30 bg-muted border-b text-left px-3 py-2 font-semibold whitespace-nowrap">Last allowance rate</th>
                <th className="sticky top-0 z-30 bg-muted border-b text-left px-3 py-2 font-semibold whitespace-nowrap">Date out</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((e) => {
                const hasAllow = e.clientRate || e.agencyRate
                return (
                  <tr key={e.id} className="border-t hover:bg-muted/60 transition-colors">
                    <td className="px-3 py-1.5 text-foreground">
                      <Link
                        href={`/dashboard/admin/human-resources/employees/${e.id}`}
                        className={cn(TAP_MD, 'inline-flex items-center font-medium text-foreground hover:text-blue-700 hover:underline transition-colors')}
                      >
                        {e.fullName ?? '—'}
                      </Link>
                      {e.guardCode && (
                        <span className="ml-2 font-mono text-xs text-muted-foreground tabular-nums" translate="no">{e.guardCode}</span>
                      )}
                    </td>
                    <td className="px-3 py-1.5 whitespace-nowrap">
                      <EmployeeStatusPill status={e.status} />
                    </td>
                    <td className="px-3 py-1.5 whitespace-nowrap">
                      {e.lastDetachmentName ? (
                        e.lastDetachmentId ? (
                          <Link href={`/dashboard/admin/clients/detachments/${e.lastDetachmentId}`} className={cn(TAP_MD, 'inline-flex items-center text-blue-700 hover:text-blue-900 hover:underline')}>
                            {e.lastDetachmentName}
                          </Link>
                        ) : e.lastDetachmentName
                      ) : <span className="text-muted-foreground">—</span>}
                      {e.otherPosts.length > 0 && (
                        <details className="text-xs text-muted-foreground">
                          <summary className={cn(TAP_MD, 'cursor-pointer content-center')}>+{e.otherPosts.length} more</summary>
                          <ul className="space-y-1 pb-1 whitespace-normal break-words">
                            {e.otherPosts.map((p, i) => (
                              <li key={p.detachmentId ?? `deleted-store-${i}`}>
                                <span className="text-foreground">{p.name ?? '—'}</span>: {formatPostRate(p)}
                              </li>
                            ))}
                          </ul>
                        </details>
                      )}
                    </td>
                    <td className="px-3 py-1.5 whitespace-nowrap text-foreground">
                      {e.position ?? <span className="text-muted-foreground">—</span>}
                    </td>
                    <td className="px-3 py-1.5 whitespace-nowrap text-foreground tabular-nums">
                      {hasAllow ? (
                        <span className="inline-flex flex-col leading-tight">
                          {e.clientRate && <span>{formatAllowance(e.clientRate)} <span className="text-xs text-muted-foreground">client</span></span>}
                          {e.agencyRate && <span>{formatAllowance(e.agencyRate)} <span className="text-xs text-muted-foreground">agency</span></span>}
                        </span>
                      ) : <span className="text-muted-foreground">—</span>}
                    </td>
                    <td className="px-3 py-1.5 whitespace-nowrap text-muted-foreground tabular-nums">
                      {e.dateOut ? <PhtDate ymd={e.dateOut} /> : '—'}
                      {e.dateOutSource === 'employment_history' && (
                        <span className="block text-xs text-muted-foreground">from employment history</span>
                      )}
                    </td>
                  </tr>
                )
              })}
              {rows.length === 0 && (
                <tr>
                  <td colSpan={6} className="px-4 py-12 text-center text-muted-foreground text-sm">
                    {all.length === 0 ? 'No permanent-out supervisors on record.' : 'No permanent-out supervisors match these filters.'}
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
        {pages > 1 && (
          <div className="flex justify-center gap-2 py-3 text-sm border-t">
            {Array.from({ length: pages }, (_, i) => i + 1).map((p) => {
              const pp = new URLSearchParams()
              pp.set('view', 'permanent_out')
              pp.set('page', String(p))
              if (query.q) pp.set('q', query.q)
              if (query.status) pp.set('status', query.status)
              if (query.sort === 'name') pp.set('sort', 'name')
              return (
                <Link key={p} href={`?${pp.toString()}`}
                  className={cn(TAP_MD, 'inline-flex items-center', p === safePage ? 'font-semibold text-blue-700' : 'text-muted-foreground')}>{p}</Link>
              )
            })}
          </div>
        )}
      </div>
    </div>
  )
}
