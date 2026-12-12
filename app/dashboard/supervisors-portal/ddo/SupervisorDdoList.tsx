'use client'

import { useMemo, useState, useTransition } from 'react'
import { toast } from 'sonner'
import { cn } from '@/lib/utils'
import type { DdoRecordRow, DdoRecordStatus } from '@/lib/ddo/records'
import { useResetTimer } from '@/lib/hooks/use-reset-timer'
import { requestDdoRegen } from './actions'
import { TAP_ALWAYS, TAP_SELECT_ALWAYS } from '@/lib/ui/tap-target'

const PRINT_BASE = '/dashboard/supervisors-portal/ddo/print'
const PDF_BASE = '/dashboard/supervisors-portal/ddo/pdf'
const PER_PAGE = 25

const STATUS_STYLE: Record<DdoRecordStatus, string> = {
  current: 'bg-green-100 text-green-700',
  superseded: 'bg-gray-100 text-gray-600',
  voided: 'bg-red-100 text-red-700',
}
const STATUS_LABEL: Record<DdoRecordStatus, string> = {
  current: 'Current', superseded: 'Superseded', voided: 'Voided',
}

export type RegenDetachment = { id: string; name: string; regenRequested: boolean }

export default function SupervisorDdoList({
  rows, detachments,
}: {
  rows: DdoRecordRow[]
  detachments: RegenDetachment[]
}) {
  const [detFilter, setDetFilter] = useState('')
  const [page, setPage] = useState(1)
  const [copiedId, setCopiedId] = useState('')
  const flashTimer = useResetTimer()
  const [pending, start] = useTransition()
  // Track requested state locally so the button flips immediately after a request.
  const [requested, setRequested] = useState<Set<string>>(
    () => new Set(detachments.filter((d) => d.regenRequested).map((d) => d.id)),
  )

  const filtered = useMemo(
    () => (detFilter ? rows.filter((r) => r.detachmentId === detFilter) : rows),
    [rows, detFilter],
  )
  const totalPages = Math.max(1, Math.ceil(filtered.length / PER_PAGE))
  const safePage = Math.min(page, totalPages)
  const pageRows = filtered.slice((safePage - 1) * PER_PAGE, safePage * PER_PAGE)

  function onCopy(no: string, id: string) {
    navigator.clipboard?.writeText(no).then(() => {
      setCopiedId(id); flashTimer.after(() => setCopiedId(''), 1500)
    })
  }

  function onRequest(detId: string) {
    const reason = window.prompt('What changed on the roster? (optional — helps the admin)')
    if (reason === null) return // user pressed Cancel — don't file a request
    start(async () => {
      const res = await requestDdoRegen(detId, reason)
      if ('error' in res) { toast.error(res.error); return }
      setRequested((prev) => new Set(prev).add(detId))
      toast.success(res.already ? 'A request is already pending for this site.' : 'Regeneration requested — an admin has been notified.')
    })
  }

  return (
    <div className="mx-auto max-w-5xl p-4 sm:p-6 space-y-6">
      <div>
        <p className="text-xs uppercase tracking-wide text-gray-500">Supervisor Portal</p>
        <h1 className="text-2xl font-bold text-gray-900">Duty Detail Orders</h1>
        <p className="mt-1 text-sm text-gray-500">
          The generated Duty Detail Orders for your detachments. View or print any record. If a roster changed,
          request a fresh DDO and an admin will regenerate it.
        </p>
      </div>

      {/* Request-regeneration panel */}
      {detachments.length > 0 && (
        <div className="rounded-lg border border-gray-200 bg-gray-50 p-3">
          <div className="mb-2 text-sm font-semibold text-gray-700">Roster changed? Request a fresh DDO</div>
          <div className="flex flex-wrap gap-2">
            {detachments.map((d) => {
              const pendingReq = requested.has(d.id)
              return (
                <div key={d.id} className="inline-flex items-center gap-2 rounded-md border border-gray-200 bg-white px-2.5 py-1 text-sm">
                  <span className="text-gray-800">{d.name}</span>
                  {pendingReq ? (
                    <span className="rounded-full bg-violet-100 px-2 py-0.5 text-xs font-medium text-violet-800">Requested ✓</span>
                  ) : (
                    <button onClick={() => onRequest(d.id)} disabled={pending}
                      className={`rounded border border-blue-600 px-2 py-0.5 text-xs text-blue-700 hover:bg-blue-50 disabled:opacity-50 ${TAP_ALWAYS}`}>
                      Request regeneration
                    </button>
                  )}
                </div>
              )
            })}
          </div>
        </div>
      )}

      {/* Filter */}
      <div className="flex flex-wrap items-center gap-2">
        <select
          value={detFilter}
          onChange={(e) => { setDetFilter(e.target.value); setPage(1) }}
          className={`rounded-md border border-gray-300 px-2 py-1 text-sm ${TAP_SELECT_ALWAYS}`}
        >
          <option value="">All detachments</option>
          {detachments.map((d) => <option key={d.id} value={d.id}>{d.name}</option>)}
        </select>
        <span className="text-xs text-gray-500">{filtered.length} record{filtered.length === 1 ? '' : 's'}</span>
      </div>

      {/* Table */}
      <div className="overflow-x-auto rounded-lg border border-gray-200">
        <table className="w-full text-sm">
          <thead className="bg-gray-50 text-left text-xs uppercase tracking-wide text-gray-500">
            <tr>
              <th className="px-3 py-2">Detachment</th>
              <th className="px-3 py-2">DDO No.</th>
              <th className="px-3 py-2">Period</th>
              <th className="px-3 py-2">Issued</th>
              <th className="px-3 py-2">Status</th>
              <th className="px-3 py-2">Generated by</th>
              <th className="px-3 py-2"></th>
            </tr>
          </thead>
          <tbody className="divide-y divide-gray-100">
            {pageRows.length === 0 && (
              <tr><td colSpan={7} className="px-3 py-8 text-center text-gray-400">No DDOs for your detachments yet.</td></tr>
            )}
            {pageRows.map((r) => {
              const voided = r.status === 'voided'
              return (
                <tr key={r.id} className={voided ? 'text-gray-400' : ''}>
                  <td className="px-3 py-2">{r.detachmentName}</td>
                  <td className="px-3 py-2 font-medium">
                    <span className={voided ? 'line-through' : ''}>{r.ddoNo}</span>
                    <button type="button" onClick={() => onCopy(r.ddoNo, r.id)}
                      className={`ml-2 text-xs text-blue-600 hover:underline ${TAP_ALWAYS}`}>
                      {copiedId === r.id ? 'Copied!' : 'Copy'}
                    </button>
                  </td>
                  <td className="px-3 py-2">{r.periodLabel}</td>
                  <td className="px-3 py-2 whitespace-nowrap">{r.issuedDate}</td>
                  <td className="px-3 py-2">
                    <span className={cn('rounded px-1.5 py-0.5 text-[10px] font-semibold', STATUS_STYLE[r.status])}
                      title={voided ? (r.voidReason ?? '') : undefined}>
                      {STATUS_LABEL[r.status]}
                    </span>
                  </td>
                  <td className="px-3 py-2">{r.generatedBy ?? '—'}</td>
                  <td className="px-3 py-2 whitespace-nowrap text-xs">
                    <a href={`${PRINT_BASE}?id=${r.id}`} target="_blank" rel="noreferrer" className={`inline-flex items-center text-blue-600 hover:underline ${TAP_ALWAYS}`}>View</a>
                    <a href={`${PDF_BASE}?id=${r.id}`} target="_blank" rel="noreferrer" className={`ml-2 inline-flex items-center text-blue-600 hover:underline ${TAP_ALWAYS}`}>PDF</a>
                  </td>
                </tr>
              )
            })}
          </tbody>
        </table>
      </div>

      {/* Pagination */}
      {totalPages > 1 && (
        <div className="flex items-center justify-between text-sm">
          <button onClick={() => setPage((p) => Math.max(1, p - 1))} disabled={safePage <= 1}
            className={`rounded border border-gray-300 px-2 py-1 disabled:opacity-50 ${TAP_ALWAYS}`}>Previous</button>
          <span className="text-gray-500">Page {safePage} of {totalPages}</span>
          <button onClick={() => setPage((p) => Math.min(totalPages, p + 1))} disabled={safePage >= totalPages}
            className={`rounded border border-gray-300 px-2 py-1 disabled:opacity-50 ${TAP_ALWAYS}`}>Next</button>
        </div>
      )}
    </div>
  )
}
