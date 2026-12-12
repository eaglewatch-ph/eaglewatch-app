'use client'

import Link from 'next/link'
import { useEffect, useState } from 'react'

export type DutyPatternRow = {
  workDate: string
  statusLabel: string
  statusCls: string
  rowCls: string
  isFocus: boolean
  dutyStreak: number | null
  offStreak: number | null
  shift: string | null
  hoursRendered: number | null
  hoursWindow: string | null   // pre-formatted "06:10 – 18:08" string (PHT)
  detachmentName: string
  detachmentId: string | null
  startSoundoffId: string | null
}

const PAGE_SIZE_OPTIONS = [5, 10, 25, 50, 100] as const
const DEFAULT_PAGE_SIZE = 10
const MOBILE_PAGE_SIZE = 5

interface Props {
  rows: DutyPatternRow[]
  isAdmin: boolean
}

export default function DutyPatternClient({ rows, isAdmin }: Props) {
  const [page, setPage] = useState(1)
  const [pageSize, setPageSize] = useState<number>(DEFAULT_PAGE_SIZE)

  useEffect(() => {
    if (typeof window === 'undefined') return
    if (window.matchMedia('(max-width: 640px)').matches) {
      setPageSize((cur) => (cur === DEFAULT_PAGE_SIZE ? MOBILE_PAGE_SIZE : cur))
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  const totalPages = Math.max(1, Math.ceil(rows.length / pageSize))
  useEffect(() => {
    if (page > totalPages) setPage(totalPages)
  }, [page, totalPages])

  const pageStart = (page - 1) * pageSize
  const visibleRows = rows.slice(pageStart, pageStart + pageSize)

  return (
    <div className="bg-white border border-gray-200 rounded-xl overflow-hidden">
      <div className="flex items-center justify-between px-4 py-3 border-b border-gray-200">
        <h2 className="text-base font-semibold text-gray-900">Consecutive duty / off pattern</h2>
        <span className="text-sm text-gray-500">{rows.length} day{rows.length !== 1 ? 's' : ''}</span>
      </div>
      {rows.length === 0 ? (
        <p className="px-4 py-6 text-sm text-gray-500">
          No DTR entries in this window. The guard may not have any duty records here.
        </p>
      ) : (
        <div className="overflow-x-auto">
          <table className="min-w-full text-sm">
            <thead className="bg-gray-50 text-xs uppercase tracking-wider text-gray-600">
              <tr>
                <th className="px-2 sm:px-3 py-2 text-left">Date</th>
                <th className="px-2 sm:px-3 py-2 text-left">Status</th>
                <th className="hidden sm:table-cell px-3 py-2 text-left">Streak</th>
                <th className="hidden md:table-cell px-3 py-2 text-left">Shift</th>
                <th className="hidden md:table-cell px-3 py-2 text-left">Hours</th>
                <th className="hidden lg:table-cell px-3 py-2 text-left">Detachment</th>
                <th className="px-2 sm:px-3 py-2 text-left">Detail</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-gray-100">
              {visibleRows.map((r) => (
                <tr key={r.workDate} className={r.rowCls}>
                  <td className="px-2 sm:px-3 py-2 whitespace-nowrap align-top">
                    <div className={r.isFocus ? 'font-semibold text-gray-900' : 'text-gray-700'}>{r.workDate}</div>
                    {r.isFocus && <div className="text-xs text-amber-700">Focus day</div>}
                  </td>
                  <td className="px-2 sm:px-3 py-2 whitespace-nowrap align-top">
                    <span className={`inline-flex text-xs font-medium px-2 py-0.5 rounded-full border ${r.statusCls}`}>
                      {r.statusLabel}
                    </span>
                    <div className="sm:hidden text-xs text-gray-500 mt-1 space-y-0.5">
                      {r.dutyStreak != null && <div>Duty streak: {r.dutyStreak}</div>}
                      {r.offStreak  != null && <div>Off streak: {r.offStreak}</div>}
                      {r.shift && <div>Shift: {r.shift}</div>}
                      {r.hoursRendered != null && <div>{r.hoursRendered.toFixed(1)} h</div>}
                    </div>
                  </td>
                  <td className="hidden sm:table-cell px-3 py-2 whitespace-nowrap text-gray-700 align-top">
                    {r.dutyStreak != null && <div className="text-xs">Duty {r.dutyStreak}</div>}
                    {r.offStreak  != null && <div className="text-xs">Off {r.offStreak}</div>}
                    {r.dutyStreak == null && r.offStreak == null && <span className="text-gray-400">—</span>}
                  </td>
                  <td className="hidden md:table-cell px-3 py-2 whitespace-nowrap text-gray-700 align-top">{r.shift ?? '—'}</td>
                  <td className="hidden md:table-cell px-3 py-2 whitespace-nowrap text-gray-700 align-top">
                    {r.hoursRendered != null ? r.hoursRendered.toFixed(1) : '—'}
                    {r.hoursWindow && <div className="text-xs text-gray-500">{r.hoursWindow}</div>}
                  </td>
                  <td className="hidden lg:table-cell px-3 py-2 whitespace-nowrap text-gray-700 align-top">
                    {r.detachmentName
                      ? (isAdmin && r.detachmentId
                          ? (
                            <Link
                              href={`/dashboard/admin/clients/detachments/${r.detachmentId}`}
                              className="text-blue-600 hover:underline"
                            >
                              {r.detachmentName}
                            </Link>
                          )
                          : r.detachmentName)
                      : '—'}
                  </td>
                  <td className="px-2 sm:px-3 py-2 align-top">
                    {r.startSoundoffId ? (
                      <Link
                        href={`/dashboard/reports/guard/soundoff/${r.startSoundoffId}`}
                        className="text-blue-600 hover:underline"
                      >
                        View
                      </Link>
                    ) : (
                      <span className="text-gray-400">—</span>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          <div className="flex flex-wrap items-center justify-between gap-2 px-4 py-2 bg-gray-50 border-t border-gray-200 text-xs text-gray-600">
            <div className="flex items-center gap-3">
              <span>
                {pageStart + 1}–{Math.min(pageStart + pageSize, rows.length)} of {rows.length}
              </span>
              <label className="flex items-center gap-1.5">
                <span>Rows per page:</span>
                <select
                  value={pageSize}
                  onChange={(e) => { setPageSize(Number(e.target.value)); setPage(1) }}
                  className="px-1.5 py-0.5 rounded border border-gray-300 bg-white"
                >
                  {PAGE_SIZE_OPTIONS.map((n) => (
                    <option key={n} value={n}>{n}</option>
                  ))}
                </select>
              </label>
            </div>
            {totalPages > 1 && (
              <div className="flex items-center gap-1">
                <button onClick={() => setPage(1)} disabled={page === 1}
                  className="px-2 py-1 rounded border border-gray-300 bg-white hover:bg-gray-100 disabled:opacity-40 disabled:cursor-not-allowed"
                  aria-label="First page">«</button>
                <button onClick={() => setPage((p) => Math.max(1, p - 1))} disabled={page === 1}
                  className="px-2 py-1 rounded border border-gray-300 bg-white hover:bg-gray-100 disabled:opacity-40 disabled:cursor-not-allowed"
                  aria-label="Previous page">‹</button>
                <span className="px-2">Page {page} of {totalPages}</span>
                <button onClick={() => setPage((p) => Math.min(totalPages, p + 1))} disabled={page === totalPages}
                  className="px-2 py-1 rounded border border-gray-300 bg-white hover:bg-gray-100 disabled:opacity-40 disabled:cursor-not-allowed"
                  aria-label="Next page">›</button>
                <button onClick={() => setPage(totalPages)} disabled={page === totalPages}
                  className="px-2 py-1 rounded border border-gray-300 bg-white hover:bg-gray-100 disabled:opacity-40 disabled:cursor-not-allowed"
                  aria-label="Last page">»</button>
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  )
}
