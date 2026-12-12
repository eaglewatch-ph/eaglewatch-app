'use client'
// app/dashboard/reports/securityassistant/payroll/stats/StatsTable.tsx
// Sortable per-SA roll-up table. Row links: Grid (the SA's payroll grid)
// and Detail (?sa= drill on this page). Idle cell opens the gap dialog.

import { useMemo, useState, type ReactNode } from 'react'
import Link from 'next/link'
import { ListExportMenu } from '@/components/dashboard/ListExportMenu'
import type { ColumnDef } from '@/lib/dashboard/csv-export'
import { formatMins, minsToHoursDecimal } from '@/lib/sa-payroll/format'
import { HOURS_UNAVAILABLE_TITLE } from '@/lib/sa-payroll/stats'
import type { CoverupPayStatus } from '@/lib/sa-payroll/coverup-reviews'
import type { SaStatsRowData } from './types'
import { TAP_SELECT_ALWAYS, TAP_MD } from '@/lib/ui/tap-target'

type SortKey =
  | 'name' | 'duties' | 'streak' | 'worked' | 'regular' | 'ot' | 'idle' | 'idlePct' | 'active'
  | 'sp' | 'det' | 'incidents' | 'other' | 'dayoffs' | 'coverups' | 'coverupPay' | 'incomplete' | 'status'

const SORT_VALUE: Record<SortKey, (r: SaStatsRowData) => string | number> = {
  name: (r) => r.name,
  duties: (r) => r.kpis.dutyCount,
  streak: (r) => r.streakDays,
  worked: (r) => r.kpis.workedMins,
  regular: (r) => r.kpis.regularMins,
  ot: (r) => r.kpis.otMins,
  idle: (r) => r.kpis.idleMins,
  idlePct: (r) => r.kpis.idlePct,
  active: (r) => r.kpis.activeMins,
  sp: (r) => r.counts.spCount,
  det: (r) => r.counts.detCount,
  incidents: (r) => r.counts.incidentCount,
  other: (r) => r.counts.otherCount,
  dayoffs: (r) => r.kpis.dayOffCount,
  coverups: (r) => r.kpis.coverupMins,
  coverupPay: (r) => r.coverupPay.needs_adjustment,
  incomplete: (r) => r.kpis.openDutyCount,
  status: (r) => r.reviewStatus,
}

// A row whose hours could not be read exports "Unavailable" in every figure column — never the zero placeholders.
const CSV_UNAVAILABLE = 'Unavailable'
const fig = (r: SaStatsRowData, v: () => string | number) => (r.hoursUnavailable ? CSV_UNAVAILABLE : v())

const CSV_COLUMNS: ColumnDef<SaStatsRowData>[] = [
  { label: 'Security Assistant', field: (r) => r.name },
  { label: 'Duties', field: (r) => fig(r, () => r.kpis.dutyCount) },
  { label: 'Duty streak (d)', field: (r) => fig(r, () => r.streakDays) },
  { label: 'Worked (h)', field: (r) => fig(r, () => minsToHoursDecimal(r.kpis.workedMins)) },
  { label: 'Regular (h)', field: (r) => fig(r, () => minsToHoursDecimal(r.kpis.regularMins)) },
  { label: 'OT (h)', field: (r) => fig(r, () => minsToHoursDecimal(r.kpis.otMins)) },
  { label: 'Active (h)', field: (r) => fig(r, () => minsToHoursDecimal(r.kpis.activeMins)) },
  { label: 'Idle (h)', field: (r) => fig(r, () => minsToHoursDecimal(r.kpis.idleMins)) },
  { label: 'Idle %', field: (r) => fig(r, () => r.kpis.idlePct) },
  { label: 'SP inspections', field: (r) => fig(r, () => r.counts.spCount) },
  { label: 'DET inspections', field: (r) => fig(r, () => r.counts.detCount) },
  { label: 'Incidents', field: (r) => fig(r, () => r.counts.incidentCount) },
  { label: 'Other activities', field: (r) => fig(r, () => r.counts.otherCount) },
  { label: 'Day-offs', field: (r) => fig(r, () => r.kpis.dayOffCount) },
  { label: 'Cover-ups', field: (r) => fig(r, () => r.kpis.coverupCount) },
  { label: 'Cover-up (h)', field: (r) => fig(r, () => minsToHoursDecimal(r.kpis.coverupMins)) },
  { label: 'CU needs adjustment', field: (r) => fig(r, () => r.coverupPay.needs_adjustment) },
  { label: 'CU via guard payroll', field: (r) => fig(r, () => r.coverupPay.via_guard_payroll) },
  { label: 'CU resolved', field: (r) => fig(r, () => r.coverupPay.resolved) },
  { label: 'Incomplete duties', field: (r) => fig(r, () => r.kpis.openDutyCount) },
  { label: 'Review status', field: (r) => r.reviewStatus },
]

/**
 * One figure cell's content: the figure, or "—" (with a tooltip) when this SA's hours could not be read. `sr` adds the
 * screen-reader sentence — set on ONE cell per row so a reader hears it once, not sixteen times.
 */
function Fig({ r, sr = false, children }: { r: SaStatsRowData; sr?: boolean; children: ReactNode }) {
  if (!r.hoursUnavailable) return <>{children}</>
  return <span title={HOURS_UNAVAILABLE_TITLE}>—{sr && <span className="sr-only"> {HOURS_UNAVAILABLE_TITLE}</span>}</span>
}

const STATUS_STYLE: Record<string, string> = {
  draft: 'bg-sky-50 text-sky-800 border-sky-200',
  submitted: 'bg-amber-50 text-amber-800 border-amber-200',
  approved: 'bg-green-50 text-green-800 border-green-200',
  denied: 'bg-red-50 text-red-800 border-red-200',
  unknown: 'bg-gray-100 text-gray-700 border-gray-300',
}

export default function StatsTable({ rows, periodId, gridHrefBase, statsHrefBase, pdfHref, onIdleClick, idleAnomalyPct }: {
  rows: SaStatsRowData[]
  periodId: string
  gridHrefBase: string
  statsHrefBase: string
  pdfHref: string | null
  onIdleClick: (saId: string) => void
  /** sa_payroll_idle_anomaly_pct setting — Idle % cell tints amber at/over this. 0 = off. */
  idleAnomalyPct: number
}) {
  const [sortKey, setSortKey] = useState<SortKey>('name')
  const [sortDir, setSortDir] = useState<1 | -1>(1)
  const [payFilter, setPayFilter] = useState<'all' | CoverupPayStatus>('all')

  const sorted = useMemo(() => {
    const get = SORT_VALUE[sortKey]
    return [...rows].sort((a, b) => {
      // Unreadable rows hold placeholder zeros: always last, whatever the key or direction.
      if (a.hoursUnavailable !== b.hoursUnavailable && sortKey !== 'name' && sortKey !== 'status') return a.hoursUnavailable ? 1 : -1
      const av = get(a), bv = get(b)
      const cmp = typeof av === 'string' ? av.localeCompare(String(bv)) : Number(av) - Number(bv)
      return cmp * sortDir
    })
  }, [rows, sortKey, sortDir])

  const filtered = useMemo(
    // An SA whose hours could not be read has placeholder zero pay counts: dropping her would read as "no such cover-ups",
    // so she stays in the filtered view, tagged "(unknown)".
    () => (payFilter === 'all' ? sorted : sorted.filter((r) => r.hoursUnavailable || r.coverupPay[payFilter] > 0)),
    [sorted, payFilter],
  )

  function toggleSort(key: SortKey) {
    if (key === sortKey) setSortDir((d) => (d === 1 ? -1 : 1))
    else { setSortKey(key); setSortDir(key === 'name' ? 1 : -1) } // numbers: biggest first
  }

  function Th({ k, children, align = 'right' }: { k: SortKey; children: ReactNode; align?: 'left' | 'right' }) {
    const active = k === sortKey
    return (
      <th className={`px-2 py-2 font-semibold text-gray-600 whitespace-nowrap ${align === 'left' ? 'text-left' : 'text-right'}`}>
        {/* `TAP_MD` rather than the page's usual `TAP_ALWAYS`: the 18-column
            roll-up has no card fallback, so a phone taps these sort buttons, but
            the density is what makes the table readable with a pointer. The
            constant floors them below `md` and reverts above it. Measured
            WebKit@390 (`e2e/tap-targets/density-exemption-probe.mjs`): button
            15.98 → 44px, header row 31.98 → 60px ONCE for the whole table;
            byte-identical 15.98 / 31.98 at 1024, scrollWidth unchanged. The
            button is already `inline-flex`, so the min-height binds as-is. */}
        <button type="button" onClick={() => toggleSort(k)}
          className={`inline-flex items-center gap-0.5 hover:text-gray-900 ${active ? 'text-gray-900' : ''} ${TAP_MD}`}>
          {children}
          <span className="text-[9px] w-2">{active ? (sortDir === 1 ? '▲' : '▼') : ''}</span>
        </button>
      </th>
    )
  }

  return (
    <div className="rounded-xl border border-gray-200 bg-white">
      <div className="flex flex-wrap items-center justify-between gap-2 px-3 py-2 border-b border-gray-100">
        <h2 className="text-sm font-semibold text-gray-900">Per-SA breakdown</h2>
        <div className="flex items-center gap-2">
          <select
            value={payFilter}
            onChange={(e) => setPayFilter(e.target.value as 'all' | CoverupPayStatus)}
            className={`text-base border border-gray-300 rounded-lg px-2 bg-white text-gray-700 ${TAP_SELECT_ALWAYS}`}
            aria-label="Filter by cover-up pay status"
          >
            <option value="all">Cover-up pay: all</option>
            <option value="needs_adjustment">Needs adjustment</option>
            <option value="via_guard_payroll">Via guard payroll</option>
            <option value="resolved">Resolved</option>
          </select>
          <ListExportMenu
            label="Per-SA breakdown"
            csv={{ filename: `sa-payroll-stats-${periodId}.csv`, columns: CSV_COLUMNS, rows: filtered }}
            pdfHref={pdfHref ?? undefined}
          />
        </div>
      </div>
      <div className="overflow-x-auto">
        <table className="w-full text-xs">
          <thead className="bg-gray-50">
            <tr>
              <Th k="name" align="left">Security Assistant</Th>
              <Th k="duties">Duties</Th>
              <Th k="streak">Streak</Th>
              <Th k="worked">Worked</Th>
              <Th k="regular">Regular</Th>
              <Th k="ot">OT</Th>
              <Th k="active">Active</Th>
              <Th k="idle">Idle</Th>
              <Th k="idlePct">Idle %</Th>
              <Th k="sp">SP</Th>
              <Th k="det">DET</Th>
              <Th k="incidents">Incid.</Th>
              <Th k="other">Other</Th>
              <Th k="dayoffs">Day-offs</Th>
              <Th k="coverups">Cover-ups</Th>
              <Th k="coverupPay">CU pay</Th>
              <Th k="incomplete">Incompl.</Th>
              <Th k="status" align="left">Status</Th>
              <th className="px-2 py-2" />
            </tr>
          </thead>
          <tbody>
            {filtered.map((r) => (
              <tr key={r.saId} className="border-t border-gray-100 hover:bg-gray-50">
                <td className="px-2 py-2 font-medium text-gray-900 whitespace-nowrap">
                  {r.name}
                  {payFilter !== 'all' && r.hoursUnavailable && <span className="ml-1 text-[10px] font-normal text-gray-500">(unknown)</span>}
                </td>
                <td className="px-2 py-2 text-right tabular-nums"><Fig r={r} sr>{r.kpis.dutyCount}</Fig></td>
                <td className="px-2 py-2 text-right tabular-nums"><Fig r={r}>{r.streakDays > 0 ? `${r.streakDays}d` : '—'}</Fig></td>
                <td className="px-2 py-2 text-right tabular-nums"><Fig r={r}>{formatMins(r.kpis.workedMins)}</Fig></td>
                <td className="px-2 py-2 text-right tabular-nums"><Fig r={r}>{formatMins(r.kpis.regularMins)}</Fig></td>
                <td className={`px-2 py-2 text-right tabular-nums ${!r.hoursUnavailable && r.kpis.otMins > 0 ? 'text-amber-700 font-medium' : ''}`}>
                  <Fig r={r}>{formatMins(r.kpis.otMins)}</Fig>
                </td>
                <td className="px-2 py-2 text-right tabular-nums"><Fig r={r}>{formatMins(r.kpis.activeMins)}</Fig></td>
                <td className="px-2 py-2 text-right tabular-nums">
                  {/* Same `TAP_MD` trade as the sort headers, and the one that costs a
                      row: 15.98 → 44px at 390 (row 32.98 → 61), byte-identical at 1024.
                      A `<button>` needs nothing but the constant. The disabled branch
                      carries it too so a zero-idle row is the same height as its
                      neighbours on a phone. */}
                  <button
                    type="button"
                    onClick={() => onIdleClick(r.saId)}
                    disabled={r.kpis.idleMins === 0}
                    className={`${r.kpis.idleMins > 0 ? 'underline decoration-dotted underline-offset-2 hover:text-blue-700' : 'text-gray-400'} ${TAP_MD}`}
                    title={r.kpis.idleMins > 0 ? 'Show idle gaps' : undefined}
                  >
                    {/* An unreadable row's placeholder idleMins is 0, so the button is already disabled. */}
                    <Fig r={r}>{formatMins(r.kpis.idleMins)}</Fig>
                  </button>
                </td>
                <td className={`px-2 py-2 text-right tabular-nums ${!r.hoursUnavailable && idleAnomalyPct > 0 && r.kpis.idlePct >= idleAnomalyPct && r.kpis.dutyCount > 0 ? 'text-amber-700 font-semibold' : ''}`}>
                  <Fig r={r}>{`${r.kpis.idlePct}%`}</Fig>
                </td>
                <td className="px-2 py-2 text-right tabular-nums"><Fig r={r}>{r.counts.spCount}</Fig></td>
                <td className="px-2 py-2 text-right tabular-nums"><Fig r={r}>{r.counts.detCount}</Fig></td>
                <td className="px-2 py-2 text-right tabular-nums"><Fig r={r}>{r.counts.incidentCount}</Fig></td>
                <td className="px-2 py-2 text-right tabular-nums"><Fig r={r}>{r.counts.otherCount}</Fig></td>
                <td className="px-2 py-2 text-right tabular-nums"><Fig r={r}>{r.kpis.dayOffCount}</Fig></td>
                <td className="px-2 py-2 text-right tabular-nums whitespace-nowrap">
                  <Fig r={r}>{r.kpis.coverupCount > 0 ? `${r.kpis.coverupCount} · ${formatMins(r.kpis.coverupMins)}` : '—'}</Fig>
                </td>
                <td className="px-2 py-2 text-right whitespace-nowrap">
                  <Fig r={r}>{r.kpis.coverupCount === 0 ? '—' : (
                    <span className="inline-flex gap-1">
                      {r.coverupPay.needs_adjustment > 0 && (
                        <span className="rounded bg-red-100 px-1 text-[10px] font-medium text-red-800">{r.coverupPay.needs_adjustment} adj</span>
                      )}
                      {r.coverupPay.via_guard_payroll > 0 && (
                        <span className="rounded bg-gray-200 px-1 text-[10px] font-medium text-gray-700">{r.coverupPay.via_guard_payroll} via</span>
                      )}
                      {r.coverupPay.resolved > 0 && (
                        <span className="rounded bg-emerald-100 px-1 text-[10px] font-medium text-emerald-800">{r.coverupPay.resolved} res</span>
                      )}
                    </span>
                  )}</Fig>
                </td>
                <td className={`px-2 py-2 text-right tabular-nums ${!r.hoursUnavailable && r.kpis.openDutyCount > 0 ? 'text-red-700 font-semibold' : ''}`}>
                  <Fig r={r}>{r.kpis.openDutyCount}</Fig>
                </td>
                <td className="px-2 py-2">
                  <span className={`inline-block rounded-full border px-2 py-0.5 text-[10px] font-medium capitalize ${STATUS_STYLE[r.reviewStatus] ?? STATUS_STYLE.draft}`}>
                    {r.reviewStatus}
                  </span>
                </td>
                <td className="px-2 py-2 whitespace-nowrap">
                  {/* Both are bare inline anchors in flow content inside the cell, so
                      the constant alone does nothing — measured 14.13px with `TAP_MD`
                      and no box, because a non-replaced inline box ignores min-height
                      (#1023). `inline-flex items-center` gives them one and
                      `md:inline` hands the original box back above `md`, which is what
                      keeps Detail's x at 819.49 on desktop. 14.13 → 44px at 390. */}
                  <Link href={`${gridHrefBase}?period=${periodId}&sa=${r.saId}`} className={`text-blue-700 hover:underline mr-2 inline-flex items-center md:inline ${TAP_MD}`}>Grid</Link>
                  <Link href={`${statsHrefBase}?period=${periodId}&sa=${r.saId}`} className={`text-blue-700 hover:underline inline-flex items-center md:inline ${TAP_MD}`}>Detail</Link>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  )
}
