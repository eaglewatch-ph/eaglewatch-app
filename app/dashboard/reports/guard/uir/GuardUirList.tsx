'use client'

// Guard's own UIR list with a Cards/Table toggle (cards default on phones).
// Extracted from the page (a server component) so the view-mode toggle can use
// client state. Same rows feed both views.
import Link from 'next/link'
import { Card, CardContent } from '@/components/ui/card'
import ReportStatusBadge from '@/components/reports/ReportStatusBadge'
import ViewToggle from '@/components/ui/ViewToggle'
import { useTableView } from '@/lib/use-table-view'
import PullToRefresh from '@/components/admin/queue-page/PullToRefresh'
import { TAP_MD } from '@/lib/ui/tap-target'
import { useSafeRefresh } from '@/lib/ui/safe-refresh'
import FiledLateChip from '@/components/uir/FiledLateChip'

type UirRow = {
  id: string
  uir_ref: string | null
  incident_date: string
  created_at?: string | null
  filed_at?: string | null
  incident_type: string | null
  review_status: string
  stores: { name: string } | null
}

// Date-only render with an explicit zone so SSR (UTC) and client (PHT) agree —
// avoids a hydration mismatch now that this renders in a client component.
function fmtDate(iso: string): string {
  return new Date(iso).toLocaleDateString('en-PH', { dateStyle: 'medium', timeZone: 'Asia/Manila' })
}

export default function GuardUirList({ records }: { records: UirRow[] }) {
  const safeRefresh = useSafeRefresh()
  const [view, changeView] = useTableView('ewGuardUirView')

  if (records.length === 0) {
    return (
      <Card>
        <CardContent className="py-10 text-center text-sm text-gray-400">No UIRs submitted yet.</CardContent>
      </Card>
    )
  }

  return (
    <PullToRefresh onRefresh={async () => { await safeRefresh() }}>
    <div className="space-y-2">
      <div className="flex justify-end">
        <ViewToggle view={view} onChange={changeView} />
      </div>

      {view === 'cards' ? (
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
          {records.map((r) => (
            // tap-ok: the whole card is the tap target (multi-line content already far exceeds 44px)
            <Link
              key={r.id}
              href={`/dashboard/reports/guard/uir/${r.id}`}
              className={`group flex flex-col rounded-lg border p-3 shadow-sm transition-colors hover:border-blue-300 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500 ${r.review_status === 'for_revision' ? 'border-amber-300 bg-amber-50/60' : 'border-gray-200 bg-white'}`}
            >
              <div className="flex items-start justify-between gap-2">
                <span className="font-mono text-xs text-gray-600">{r.uir_ref ?? '—'}</span>
                <ReportStatusBadge value={r.review_status} />
              </div>
              <p className="mt-1 text-sm font-semibold text-gray-900 leading-tight">{r.incident_type ?? '—'}</p>
              <div className="mt-1.5 space-y-0.5 text-[11px]">
                <div className="flex items-baseline gap-1"><span className="text-gray-400">Date</span><span className="text-gray-700">{fmtDate(r.incident_date)}</span><FiledLateChip incidentAt={r.incident_date} filedAt={r.filed_at} createdAt={r.created_at} className="ml-1" /></div>
                <div className="flex items-baseline gap-1 min-w-0"><span className="text-gray-400 shrink-0">Store</span><span className="text-gray-700 truncate">{r.stores?.name ?? '—'}</span></div>
              </div>
              <div className="mt-2 flex items-center justify-end border-t border-gray-100 pt-1.5">
                <span className="text-[11px] font-medium text-gray-400 group-hover:text-blue-600 transition-colors">
                  {r.review_status === 'for_revision' ? 'Edit →' : 'View →'}
                </span>
              </div>
            </Link>
          ))}
        </div>
      ) : (
        <Card>
          <div className="overflow-auto overscroll-contain max-h-[70dvh]">
            <table className="w-full text-sm">
              <thead className="bg-gray-50 text-xs text-gray-600 sticky top-0 z-10 [&_th]:bg-gray-50 [&_th]:shadow-[inset_0_-1px_0_#e5e7eb]">
                <tr>
                  <th className="px-4 py-2 text-left font-medium">UIR Ref</th>
                  <th className="px-4 py-2 text-left font-medium">Date</th>
                  <th className="px-4 py-2 text-left font-medium">Type</th>
                  <th className="px-4 py-2 text-left font-medium">Store</th>
                  <th className="px-4 py-2 text-left font-medium">Status</th>
                  <th className="px-4 py-2" />
                </tr>
              </thead>
              <tbody>
                {records.map((r) => (
                  <tr key={r.id} className={`border-t border-gray-100 hover:bg-gray-50 ${r.review_status === 'for_revision' ? 'bg-amber-50/50' : ''}`}>
                    <td className="px-4 py-2 font-mono text-xs text-gray-600">{r.uir_ref ?? '—'}</td>
                    <td className="px-4 py-2 text-gray-900 whitespace-nowrap">{fmtDate(r.incident_date)} <FiledLateChip incidentAt={r.incident_date} filedAt={r.filed_at} createdAt={r.created_at} className="ml-1" /></td>
                    <td className="px-4 py-2 text-gray-700">{r.incident_type ?? '—'}</td>
                    <td className="px-4 py-2 text-gray-600">{r.stores?.name ?? '—'}</td>
                    <td className="px-4 py-2"><ReportStatusBadge value={r.review_status} /></td>
                    <td className="px-4 py-2 text-right">
                      <Link href={`/dashboard/reports/guard/uir/${r.id}`} className={`inline-flex items-center text-sm text-blue-600 hover:text-blue-700 font-medium ${TAP_MD}`}>
                        {r.review_status === 'for_revision' ? 'Edit →' : 'View →'}
                      </Link>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </Card>
      )}
    </div>
    </PullToRefresh>
  )
}
