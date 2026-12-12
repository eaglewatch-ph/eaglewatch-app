'use client'

import { Fragment, useEffect, useMemo, useState, useTransition } from 'react'
import Link from 'next/link'
import {
  ATTENDANCE_LABELS,
  UIR_LABELS,
  UIR_LACKING_TOOLTIP,
  INSPECTION_LABELS,
  KIND_BADGE_CLASSES,
} from '@/lib/deviations/labels'
import PeriodFilterChips from '@/components/PeriodFilterChips'
import DeviationLoadBanner, { emptyTextFor } from '@/components/deviations/DeviationLoadBanner'
import type { DeviationLoadFailure } from '@/lib/deviations/load-error'
import { useUrlParams } from '@/lib/use-url-params'
import { addDaysPHT, addYearsPHT, diffDaysPHT } from '@/lib/datetime/pht'
import type {
  AttendanceDeviation,
  UirDeviation,
  InspectionDeviation,
  DeviationRow,
} from '@/components/reports/NonComplianceDashboard'

interface Props {
  attendance: AttendanceDeviation[]
  uir: UirDeviation[]
  inspection: InspectionDeviation[]
  periodStart: string
  periodEnd: string
  /** Set when a read behind these lists failed — see loadDeviationsForGuard. */
  loadError?: DeviationLoadFailure | null
  // Server-computed (todayPHT()) — never derive from the device clock here,
  // or the server HTML and the device clock can disagree and fail hydration.
  today: string
}

export default function EmployeeDeviationsClient({
  attendance,
  uir,
  inspection,
  periodStart,
  periodEnd,
  loadError = null,
  today,
}: Props) {
  const { writeParams } = useUrlParams()
  const [isPending, startTransition] = useTransition()

  const [draftStart, setDraftStart] = useState(periodStart)
  const [draftEnd, setDraftEnd] = useState(periodEnd)

  function navigate(updates: Record<string, string | null>) {
    startTransition(() => {
      writeParams((params) => {
        for (const [k, v] of Object.entries(updates)) {
          if (v === null || v === '') params.delete(k)
          else params.set(k, v)
        }
      }, { push: true })
    })
  }

  function setPreset(days: number | 'all') {
    const end = today
    if (days === 'all') {
      navigate({ periodStart: addYearsPHT(end, -1), periodEnd: end })
      return
    }
    navigate({ periodStart: addDaysPHT(end, -days), periodEnd: end })
  }

  // `today` is server-computed (todayPHT()) — never derive it from the device
  // clock here, or the server HTML and the device clock can disagree and
  // fail hydration.
  const activePreset = useMemo(() => {
    if (periodEnd !== today) return null
    const days = diffDaysPHT(periodStart, today)
    if (days === 1) return '1d'
    if (days === 7) return '7d'
    if (days === 30) return '30d'
    if (days >= 360) return 'all'
    return null
  }, [periodStart, periodEnd, today])

  const total = attendance.length + uir.length + inspection.length

  return (
    <>
      {/* Top progress bar — shows during any filter/URL navigation */}
      {isPending && (
        <div className="fixed top-0 left-0 right-0 h-0.5 bg-blue-600 z-50 animate-pulse" />
      )}

      {loadError && (
        <DeviationLoadBanner
          failure={loadError}
          onShortenPeriod={() => setPreset(7)}
          className="mb-4"
        />
      )}

      {/* Period filter */}
      <div className="bg-white border border-gray-200 rounded-xl p-3 sm:p-4">
        <PeriodFilterChips
          periodStart={periodStart}
          periodEnd={periodEnd}
          isPending={isPending}
          onChange={(start, end) => {
            const updates: Record<string, string | null> = {}
            if (start !== periodStart) updates.periodStart = start
            if (end   !== periodEnd)   updates.periodEnd   = end
            if (Object.keys(updates).length) navigate(updates)
          }}
          today={today}
        />
        <div className="text-sm text-gray-500 mt-2">
          {loadError?.fatal
            ? "This period couldn't be loaded — the counts below are unknown, not zero."
            : total === 0 ? 'No deviations in this period.' : `${total} total deviation${total !== 1 ? 's' : ''}`}
        </div>
      </div>

      <SimpleSection
        title="Attendance"
        rows={attendance}
        labelMap={ATTENDANCE_LABELS}
        emptyText={emptyTextFor(loadError, 'No attendance deviations in this period.')}
      />

      <SimpleSection
        title="UIR"
        rows={uir}
        labelMap={UIR_LABELS}
        emptyText={emptyTextFor(loadError, 'No UIR deviations in this period.')}
      />

      <SimpleSection
        title="Inspection"
        rows={inspection}
        labelMap={INSPECTION_LABELS}
        emptyText={emptyTextFor(loadError, 'No inspection deviations in this period.')}
      />
    </>
  )
}

const PAGE_SIZE_OPTIONS = [5, 10, 25, 50, 100, 250] as const
const DEFAULT_PAGE_SIZE = 10
const MOBILE_PAGE_SIZE = 5

function useMobileDefaultPageSize(setPageSize: (updater: (cur: number) => number) => void) {
  useEffect(() => {
    if (typeof window === 'undefined') return
    if (window.matchMedia('(max-width: 640px)').matches) {
      setPageSize((cur) => (cur === DEFAULT_PAGE_SIZE ? MOBILE_PAGE_SIZE : cur))
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])
}

function SimpleSection<K extends string>({
  title,
  rows,
  labelMap,
  emptyText,
}: {
  title: string
  rows: (DeviationRow & { kind: K })[]
  labelMap: Record<K, string>
  emptyText: string
}) {
  const [page, setPage] = useState(1)
  const [pageSize, setPageSize] = useState<number>(DEFAULT_PAGE_SIZE)
  useMobileDefaultPageSize(setPageSize)
  const [kindFilter, setKindFilter] = useState<K | null>(null)

  // Tally per kind for the header pills (always over the unfiltered set)
  const kindCounts = useMemo(() => {
    const m = new Map<K, number>()
    for (const r of rows) m.set(r.kind, (m.get(r.kind) ?? 0) + 1)
    return [...m.entries()].sort((a, b) => b[1] - a[1])
  }, [rows])

  const filteredRows = useMemo(
    () => (kindFilter ? rows.filter((r) => r.kind === kindFilter) : rows),
    [rows, kindFilter],
  )

  const totalPages = Math.max(1, Math.ceil(filteredRows.length / pageSize))
  useEffect(() => {
    if (page > totalPages) setPage(totalPages)
  }, [page, totalPages])
  // Reset to page 1 when the filter changes
  useEffect(() => {
    setPage(1)
  }, [kindFilter])
  const pageStart = (page - 1) * pageSize
  const visibleRows = filteredRows.slice(pageStart, pageStart + pageSize)

  return (
    <div className="bg-white border border-gray-200 rounded-xl overflow-hidden">
      <div className="flex items-center justify-between px-4 py-3 border-b border-gray-200 flex-wrap gap-2">
        <div className="flex items-center gap-3">
          <h2 className="text-base font-semibold text-gray-900">{title}</h2>
          <span className="text-sm text-gray-500">
            {kindFilter ? `${filteredRows.length} of ${rows.length}` : rows.length}
          </span>
        </div>
        {rows.length > 0 && (
          <div className="flex items-center gap-1.5 flex-wrap">
            <button
              onClick={() => setKindFilter(null)}
              className={`text-xs font-medium px-2 py-0.5 rounded-full border transition ${
                kindFilter === null
                  ? 'bg-gray-900 text-white border-gray-900'
                  : 'bg-white text-gray-700 border-gray-300 hover:bg-gray-50'
              }`}
            >
              All
            </button>
            {kindCounts.map(([k, n]) => {
              const selected = kindFilter === k
              return (
                <button
                  key={k}
                  onClick={() => setKindFilter(selected ? null : k)}
                  className={`text-xs font-medium px-2 py-0.5 rounded-full border transition ${
                    selected
                      ? `${KIND_BADGE_CLASSES[k] ?? 'bg-gray-100 text-gray-700 border-gray-300'} ring-2 ring-offset-1 ring-blue-500`
                      : `${KIND_BADGE_CLASSES[k] ?? 'bg-gray-100 text-gray-700 border-gray-300'} opacity-80 hover:opacity-100`
                  }`}
                  title={`${selected ? `Clear ${labelMap[k]} filter` : `Filter to ${labelMap[k]}`}${k === 'lacking' ? ` (${UIR_LACKING_TOOLTIP})` : ''}`}
                >
                  {labelMap[k]}: {n}
                </button>
              )
            })}
          </div>
        )}
      </div>
      {rows.length === 0 ? (
        <p className="px-4 py-6 text-sm text-gray-500">{emptyText}</p>
      ) : filteredRows.length === 0 ? (
        <p className="px-4 py-6 text-sm text-gray-500">No rows match the active filter.</p>
      ) : (
        <div className="overflow-x-auto">
          <table className="min-w-full text-sm">
            <thead className="bg-gray-50 text-xs uppercase tracking-wider text-gray-600">
              <tr>
                <th className="px-2 sm:px-3 py-2 text-left">Type</th>
                <th className="px-2 sm:px-3 py-2 text-left">Date</th>
                <th className="hidden md:table-cell px-3 py-2 text-left">Detachment</th>
                <th className="hidden lg:table-cell px-3 py-2 text-left">SA</th>
                <th className="px-2 sm:px-3 py-2 text-left">Detail</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-gray-100">
              {visibleRows.map((r) => (
                <tr key={r.id} className="hover:bg-gray-50">
                  <td className="px-2 sm:px-3 py-2 align-top">
                    <span className={`inline-flex text-xs font-medium px-2 py-0.5 rounded-full border ${KIND_BADGE_CLASSES[r.kind] ?? 'bg-gray-100 text-gray-700 border-gray-300'}`}>
                      {r.badgeLabel ?? labelMap[r.kind]}
                    </span>
                    <div className="md:hidden text-xs text-gray-500 mt-1">{r.detachmentName}</div>
                    {r.saName && <div className="lg:hidden text-xs text-gray-400">SA: {r.saName}</div>}
                  </td>
                  <td className="px-2 sm:px-3 py-2 whitespace-nowrap text-gray-700 align-top">
                    <div>{r.date}</div>
                    {(r.time || r.shift) && (
                      <div className="text-xs text-gray-500">
                        {r.time}{r.time && r.shift ? ' · ' : ''}{r.shift}
                      </div>
                    )}
                  </td>
                  <td className="hidden md:table-cell px-3 py-2 text-gray-700 align-top">{r.detachmentName}</td>
                  <td className="hidden lg:table-cell px-3 py-2 whitespace-nowrap text-gray-700 align-top">{r.saName ?? '—'}</td>
                  <td className="px-2 sm:px-3 py-2 text-gray-600 align-top">
                    {r.href ? (
                      <Link href={r.href} className="text-blue-600 hover:underline">
                        {r.detail ?? 'View'}
                      </Link>
                    ) : (
                      <Fragment>{r.detail ?? ''}</Fragment>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          <div className="flex flex-wrap items-center justify-between gap-2 px-4 py-2 bg-gray-50 border-t border-gray-200 text-xs text-gray-600">
            <div className="flex items-center gap-3">
              <span>
                {pageStart + 1}–{Math.min(pageStart + pageSize, filteredRows.length)} of {filteredRows.length}
              </span>
              <label className="flex items-center gap-1.5">
                <span>Rows per page:</span>
                <select
                  value={pageSize}
                  onChange={(e) => {
                    setPageSize(Number(e.target.value))
                    setPage(1)
                  }}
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
                <button
                  onClick={() => setPage(1)}
                  disabled={page === 1}
                  className="px-2 py-1 rounded border border-gray-300 bg-white hover:bg-gray-100 disabled:opacity-40 disabled:cursor-not-allowed"
                  aria-label="First page"
                >
                  «
                </button>
                <button
                  onClick={() => setPage((p) => Math.max(1, p - 1))}
                  disabled={page === 1}
                  className="px-2 py-1 rounded border border-gray-300 bg-white hover:bg-gray-100 disabled:opacity-40 disabled:cursor-not-allowed"
                  aria-label="Previous page"
                >
                  ‹
                </button>
                <span className="px-2">Page {page} of {totalPages}</span>
                <button
                  onClick={() => setPage((p) => Math.min(totalPages, p + 1))}
                  disabled={page === totalPages}
                  className="px-2 py-1 rounded border border-gray-300 bg-white hover:bg-gray-100 disabled:opacity-40 disabled:cursor-not-allowed"
                  aria-label="Next page"
                >
                  ›
                </button>
                <button
                  onClick={() => setPage(totalPages)}
                  disabled={page === totalPages}
                  className="px-2 py-1 rounded border border-gray-300 bg-white hover:bg-gray-100 disabled:opacity-40 disabled:cursor-not-allowed"
                  aria-label="Last page"
                >
                  »
                </button>
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  )
}
