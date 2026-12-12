'use client'
import { useState, useTransition } from 'react'
import Link from 'next/link'
import { useSearchParams } from 'next/navigation'
import { toneForRequestType, type IdofHistoryRow } from '@/lib/idof/history-row'
import IdofAccountingCell from '@/app/dashboard/admin/clients/detachments/[id]/IdofAccountingCell'
import { notifyAccountingForIdof } from './actions'
import { cn } from '@/lib/utils'
import { TAP_MD } from '@/lib/ui/tap-target'

function Pill({ className, children, title }: { className: string; children: React.ReactNode; title?: string }) {
  return <span title={title} className={`inline-flex items-center rounded-full px-2 py-0.5 text-[11px] font-medium ${className}`}>{children}</span>
}

// Read-only here: the ledger on the detachment page owns the "<Kind> today" buttons (canEdit=false renders dates only).
function AccountingDates({ r }: { r: IdofHistoryRow }) {
  return (
    <IdofAccountingCell
      detachmentId={r.detachmentId}
      idofId={r.entryId}
      informedAt={r.accountingInformedAt}
      informedBy={r.accountingInformedBy}
      confirmedAt={r.accountingConfirmedAt}
      confirmedByName={r.accountingConfirmedByName}
      canEdit={false}
      reportOwned={r.fromAugmentationReport}
    />
  )
}

function NotifyAccountingButton({ idofId }: { idofId: string }) {
  const [pending, start] = useTransition()
  const [state, setState] = useState<'idle' | 'sent' | 'error'>('idle')
  if (state === 'sent') return <span className="text-green-600 text-xs">Notified ✓</span>
  return (
    <button
      type="button"
      disabled={pending}
      onClick={() =>
        start(async () => {
          const res = await notifyAccountingForIdof(idofId)
          setState(res.ok ? 'sent' : 'error')
        })
      }
      className={cn(TAP_MD, 'px-2 py-0.5 rounded text-xs border border-amber-300 text-amber-700 hover:bg-amber-50 disabled:opacity-50')}
    >
      {pending ? 'Notifying…' : state === 'error' ? 'Retry notify' : 'Notify accounting'}
    </button>
  )
}

/** The CSV export link for the ledger as currently filtered. On the Waiting on Accounting tab the constraint lives in the
 *  path, not the URL, so it is added here — the export route (one URL for both tabs) only sees query params. */
export function historyExportHref(current: Iterable<[string, string]>, waitingOnly: boolean): string {
  const p = new URLSearchParams({ ...Object.fromEntries(current), view: 'history' })
  if (waitingOnly) p.set('waiting', '1')
  return `/dashboard/admin/clients/idof/export?${p.toString()}`
}

export function HistoryTableClient({ rows, waitingOnly = false }: { rows: IdofHistoryRow[]; waitingOnly?: boolean }) {
  const sp = useSearchParams()
  const exportHref = historyExportHref(sp.entries(), waitingOnly)

  return (
    <div className="rounded-xl border border-gray-200 bg-white overflow-hidden">
      <div className="flex items-center justify-between px-3 py-2 border-b border-gray-100">
        <span className="text-sm text-gray-500">{rows.length} shown</span>
        <a href={exportHref} className={cn(TAP_MD, 'inline-flex items-center text-sm rounded-lg border border-gray-300 px-3 py-1.5 hover:bg-gray-50 focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-500')}>Export CSV</a>
      </div>

      {/* Desktop */}
      <div className="hidden md:block overflow-x-auto">
        <table className="w-full text-sm">
          <thead className="bg-gray-50 text-gray-500 text-xs">
            <tr>
              <th scope="col" className="text-left px-3 py-2 sticky top-0 z-10 bg-gray-50">Site</th>
              <th scope="col" className="text-left px-3 py-2 sticky top-0 z-10 bg-gray-50">Client</th>
              <th scope="col" className="text-left px-3 py-2 sticky top-0 z-10 bg-gray-50">Change</th>
              <th scope="col" className="text-right px-3 py-2 sticky top-0 z-10 bg-gray-50">Heads</th>
              <th scope="col" className="text-left px-3 py-2 sticky top-0 z-10 bg-gray-50">Start</th>
              <th scope="col" className="text-left px-3 py-2 sticky top-0 z-10 bg-gray-50">End</th>
              <th scope="col" className="text-left px-3 py-2 sticky top-0 z-10 bg-gray-50">Paper trail</th>
              <th scope="col" className="text-left px-3 py-2 sticky top-0 z-10 bg-gray-50">Accounting</th>
              <th scope="col" className="text-left px-3 py-2 sticky top-0 z-10 bg-gray-50">Source</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((r) => (
              <tr key={r.entryId} className="border-t border-gray-100 hover:bg-gray-50">
                <td className="px-3 py-2">
                  {/* tap-ok: this <tr> is inside the `hidden md:block` desktop table (line 47),
                      paired with the `md:hidden` mobile card list below (line 101) — this Link
                      never renders below md. TAP_MD would land here; declined because it's inert. */}
                  <Link href={r.editHref} className="text-blue-600 hover:underline font-medium">{r.site}</Link>
                  {r.flagged && <span title={r.flagReason ?? 'Flagged'} className="ml-1 text-amber-600">⚠</span>}
                </td>
                <td className="px-3 py-2 text-gray-600">{r.client ?? '—'}</td>
                <td className="px-3 py-2">
                  <Pill className={toneForRequestType(r.requestType)}>{r.requestType === 'decrease' ? 'Decrease' : 'Increase'}</Pill>
                  {r.postType === 'temporary' && <Pill className="ml-1 bg-purple-100 text-purple-700">Temporary</Pill>}
                  {r.isHistorical && <Pill className="ml-1 bg-slate-100 text-slate-600" title="Backfilled from the IDOF sheet">Historical</Pill>}
                  {r.fromAugmentationReport && <Pill className="ml-1 bg-indigo-100 text-indigo-700" title="Materialized by an approved augmentation report — read-only here">From report</Pill>}
                </td>
                <td className="px-3 py-2 text-right tabular-nums">{r.heads}</td>
                <td className="px-3 py-2 tabular-nums">{r.startDate}</td>
                <td className="px-3 py-2 tabular-nums text-gray-500">{r.displayEndDate ?? '—'}</td>
                <td className="px-3 py-2">
                  {r.missingPaperTrail
                    ? <span className="text-amber-600 text-xs">Incomplete</span>
                    : <span className="text-green-600 text-xs">Complete</span>}
                  {r.accountingInformedAt == null && !r.isHistorical ? (
                    <div className="mt-1"><NotifyAccountingButton idofId={r.entryId} /></div>
                  ) : null}
                </td>
                <td className="px-3 py-2 text-gray-600"><AccountingDates r={r} /></td>
                <td className="px-3 py-2 text-gray-500 text-xs">{r.source}</td>
              </tr>
            ))}
            {rows.length === 0 && (
              <tr><td colSpan={9} className="px-3 py-8 text-center text-gray-400">No IDOF entries match these filters.</td></tr>
            )}
          </tbody>
        </table>
      </div>

      {/* Mobile cards. The navigation <Link> and the Notify button are SIBLINGS,
          never nested — a <button> inside an <a> is invalid HTML + confuses SRs. */}
      <div className="md:hidden divide-y divide-gray-100">
        {rows.map((r) => (
          <div key={r.entryId} className="p-3">
            <Link href={r.editHref} className={cn(TAP_MD, 'block active:bg-gray-50')}>
              <div className="flex items-center justify-between">
                <span className="font-medium">{r.site} {r.flagged && <span className="text-amber-600">⚠</span>}</span>
                <span className="tabular-nums text-sm">{r.heads} hd</span>
              </div>
              <div className="text-xs text-gray-500">{r.client ?? '—'} · {r.startDate}</div>
              <div className="mt-1 flex flex-wrap gap-1">
                <Pill className={toneForRequestType(r.requestType)}>{r.requestType === 'decrease' ? 'Decrease' : 'Increase'}</Pill>
                {r.postType === 'temporary' && <Pill className="bg-purple-100 text-purple-700">Temporary</Pill>}
                {r.isHistorical && <Pill className="bg-slate-100 text-slate-600">Historical</Pill>}
                {r.fromAugmentationReport && <Pill className="bg-indigo-100 text-indigo-700">From report</Pill>}
                {r.missingPaperTrail && <Pill className="bg-amber-100 text-amber-700">No paper trail</Pill>}
              </div>
            </Link>
            <div className="mt-2 px-1 text-gray-600"><AccountingDates r={r} /></div>
            {r.accountingInformedAt == null && !r.isHistorical ? (
              <div className="mt-2"><NotifyAccountingButton idofId={r.entryId} /></div>
            ) : null}
          </div>
        ))}
        {rows.length === 0 && <div className="p-8 text-center text-gray-400 text-sm">No IDOF entries match these filters.</div>}
      </div>
    </div>
  )
}
