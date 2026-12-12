'use client'

import { Fragment, useState, useMemo, useTransition } from 'react'
import { usePathname, useRouter } from 'next/navigation'
import { toast } from 'sonner'
import ConfirmActionDialog from '@/components/ConfirmActionDialog'
import { isNextRedirect } from '@/lib/offline/queue-handlers'
import { addBreadcrumbLazy } from '@/lib/monitoring/sentry-lazy'
import { noteServerReached, useSafeRefresh } from '@/lib/ui/safe-refresh'
import { maybeDoneText, actionFailureText } from '@/lib/ui/failure-text'
import { isSignedOutRejection } from '@/lib/auth/signed-out'
import PeriodFilterChips from '@/components/PeriodFilterChips'
import InspectionTable, { type InspectionRow } from './InspectionTable'
import ViewToggle from '@/components/ui/ViewToggle'
import { useTableView } from '@/lib/use-table-view'
import { escapeCsvCell } from '@/lib/csv'
import { inspectionInstant } from '@/lib/inspections/inspection-instant'
import {
  describeInspectionRange, inspectionLookbackStart, inspectionRangeHref, mergeSaRoster, NO_SA_ID, NO_SA_RECORDED, overdueStoreIds, saActivityKey, saSelectOptions,
  type InspectionListFilters,
} from '@/lib/soundoff/inspection-list-filters'
import { trendMonthKeys } from '@/lib/inspections/monthly-scores'
import { useRowSelection } from '@/components/admin/bulk/useRowSelection'
import BulkBar, { type BulkBarAction } from '@/components/admin/bulk/BulkBar'
import { softDeleteInspections } from '@/app/dashboard/admin/reports-trash/actions'
import { spCheckLabel, type SpInspectionBrand } from '@/lib/inspections/sp-check-labels'
import { TAP_MD, TAP_ICON_MD, TAP_SELECT_MD } from '@/lib/ui/tap-target'

type SoftDeleteFn = (ids: string[]) => Promise<{ ok: boolean; count?: number; skipped?: number; error?: string }>

const CHECKLIST_ITEMS = [
  { key: 'travel_path_signed',             label: 'Travel Path Signed' },
  { key: 'health_declaration_done',        label: 'Health Declaration' },
  { key: 'opening_closing_checklist_done', label: 'Opening/Closing Checklist' },
  { key: 'lfo_compliant',                  label: 'LFO Compliant' },
  { key: 'tickler_policy_compliant',       label: 'Tickler Policy' },
  { key: 'bag_inspection_compliant',       label: 'Bag Inspection' },
  { key: 'midnight_sales_violation',       label: 'Midnight Sales Violation' },
  { key: 'parking_overstaying',            label: 'Parking/Overstaying' },
  { key: 'break_receipts_compliant',       label: 'Break Receipts' },
  { key: 'generator_set_ok',               label: 'Generator Set' },
  { key: 'alarm_backdoor_ok',              label: 'Alarm/Backdoor' },
  { key: 'parking_monitored',              label: 'Parking Monitored' },
  { key: 'rm_mic_on_duty',                 label: 'RM/MIC On Duty' },
] as const

type ChecklistKey = typeof CHECKLIST_ITEMS[number]['key']

export type FullInspectionRow = InspectionRow & Record<ChecklistKey, boolean>

interface Props {
  allRecords: FullInspectionRow[]
  isElevated: boolean
  stores: { id: string; name: string; ds_count: number; ns_count: number; augment_count: number; client_id: string | null; has_authorized?: boolean }[]
  clients: { id: string; name: string }[]
  employees: { id: string; full_name: string }[]
  saStoreAssignments: { sa_id: string; store_id: string }[]
  /** URL prefix for the per-row view link. Defaults to the McDo path inside InspectionTable. */
  viewUrlPrefix?: string
  /** When true, the current user is an admin — can delete any row. */
  isAdmin?: boolean
  /** The current user's auth id — used to determine if a row is owner-deletable. */
  currentUserId?: string
  /** Override the soft-delete server action (defaults to McDo's softDeleteInspections). */
  softDelete?: SoftDeleteFn
  /** Trash tab key to link to after bulk delete (defaults to 'inspection' for McDo). */
  trashTab?: string
  /** Audit resource_type for the "View audit log" deep-link (defaults to 'sa_inspection' for McDo). */
  auditResource?: string
  /** Set of inspection ids that have a live (unrevoked, unexpired) public share link.
   *  Passed from the server page after a batched admin-client read. Optional — no chips when absent. */
  liveShareIds?: Set<string>
  /** Average score and scored-visit count per PHT month ('YYYY-MM'), computed by the database over the visit instant (independent of
   *  the selected range). Drives the trend chart. Undefined (a failed read): the chart says the trend is unavailable (it never averages
   *  `allRecords`, which is limited to the range). A month absent from the map is an empty bar. */
  monthlyScores?: Record<string, { avg: number; count: number }>
  /** Client brand — drives the SP check labels (McDonald's food-service vs Planet
   *  Sports retail). Defaults to McDonald's; Planet Sports passes 'planet_sports'. */
  brand?: SpInspectionBrand
  /** The PHT day range `allRecords` was read for (the server applies it to inspected_at; an end of '' is open; the start never is, the server floors it at 12 months). Changing it navigates
   *  (?start=&end=), so the server re-reads: the dashboard never filters by date itself. */
  range: { start: string; end: string }
  /** The range the list opens on with no ?start/?end: the last 14 days, or the days of a sound-off duty window. "Clear all" returns to it. */
  baselineRange: { start: string; end: string }
  /** The page's URL filters (sa_id, from, to, store_id), kept exactly as they are when the range changes. */
  urlFilters?: InspectionListFilters
  /** The page's store_id filter: the Overdue Stores card then covers that one store only (no other store has loaded rows). */
  scopeStoreId?: string
  // Server-computed — never derive `today` from the device clock
  // here, or the server HTML and the device clock can disagree and fail
  // hydration.
  today: string
}

function StatCard({ label, value, color }: { label: string; value: string | number; color: string }) {
  return (
    <div className={`rounded-xl border p-4 ${color}`}>
      <p className="text-2xl font-bold">{value}</p>
      <p className="text-xs font-medium mt-0.5 opacity-80">{label}</p>
    </div>
  )
}

function scoreColor(v: number | null): string {
  if (v == null) return 'text-gray-400'
  if (v >= 7) return 'text-green-700'
  if (v >= 4) return 'text-amber-600'
  return 'text-red-600'
}
function scoreCardColor(v: number | null): string {
  if (v == null) return 'bg-gray-50 border-gray-200 text-gray-800'
  if (v >= 7) return 'bg-green-50 border-green-200 text-green-900'
  if (v >= 4) return 'bg-amber-50 border-amber-200 text-amber-900'
  return 'bg-red-50 border-red-200 text-red-900'
}

function exportCSV(records: FullInspectionRow[], dateFrom: string, dateTo: string, today: string) {
  const headers = ['Ref', 'Visit date', 'Filed', 'Store', 'Guard', 'SA', 'Score']
  const rows = records.map(r => [
    r.inspection_ref ?? '',
    new Date(inspectionInstant(r)).toLocaleDateString('en-PH', { timeZone: 'Asia/Manila' }),
    new Date(r.submitted_at).toLocaleDateString('en-PH', { timeZone: 'Asia/Manila' }),
    r.stores?.name ?? '',
    r.guard_name ?? '',
    r.security_assistants?.full_name ?? '',
    r.overall_score != null ? r.overall_score.toFixed(1) : '',
  ].map(escapeCsvCell).join(','))
  const csv = [headers.map(escapeCsvCell).join(','), ...rows].join('\n')
  const blob = new Blob([csv], { type: 'text/csv;charset=utf-8;' })
  const url = URL.createObjectURL(blob)
  const a = document.createElement('a')
  const suffix = dateFrom && dateTo ? `${dateFrom}_to_${dateTo}`
    : dateFrom ? `from_${dateFrom}`
    : dateTo   ? `until_${dateTo}`
    : today
  a.href = url
  a.download = `inspections-${suffix}.csv`
  a.click()
  URL.revokeObjectURL(url)
}

function TrendChart({ today, monthlyScores }: { today: string; monthlyScores?: Record<string, { avg: number; count: number }> }) {
  const months = useMemo(() => {
    // `today` is server-computed (todayPHT()) — never derive it from the
    // device clock here, or the server HTML and the device clock can
    // disagree and fail hydration. The 'YYYY-MM' keys are PHT months from
    // that `today`; the label is built from the key at noon UTC so SSR (UTC)
    // and client (PHT) always agree.
    const keys = trendMonthKeys(today)
    return keys.map(key => {
      const [yr, mo] = key.split('-').map(Number)
      const d = new Date(Date.UTC(yr, mo - 1, 1))
      const monthLabel = d.toLocaleString('en-PH', { month: 'short', timeZone: 'UTC' })
      const yearLabel = d.getUTCFullYear().toString()
      let avg: number | null = null
      let count = 0
      const m = monthlyScores?.[key]
      if (m) { avg = Math.round(m.avg * 10) / 10; count = m.count }
      return { monthLabel, yearLabel, avg, count }
    })
  }, [today, monthlyScores])

  const BAR_H = 80

  // A failed read must not be replaced by an average of the loaded rows: they are limited to the selected range, so it would be a
  // different number under the same "Last 6 Months" title.
  if (!monthlyScores) {
    return (
      <div className="bg-white rounded-xl border border-gray-200 p-5">
        <p className="text-xs font-semibold text-gray-500 uppercase tracking-wide mb-4">Average Score Trend (Last 6 Months)</p>
        <p role="status" className="text-sm text-gray-500">Trend unavailable. Please refresh.</p>
      </div>
    )
  }

  return (
    <div className="bg-white rounded-xl border border-gray-200 p-5">
      <p className="text-xs font-semibold text-gray-500 uppercase tracking-wide mb-4">Average Score Trend (Last 6 Months)</p>
      <div className="flex items-end gap-2" style={{ height: `${BAR_H}px` }}>
        {months.map(({ monthLabel, yearLabel, avg, count }) => {
          const barH = avg != null ? Math.max(Math.round((avg / 10) * BAR_H), 8) : 0
          const barColor = avg == null ? '' : avg >= 7 ? 'bg-green-400' : avg >= 4 ? 'bg-amber-400' : 'bg-red-400'
          return (
            <div key={`${monthLabel}-${yearLabel}`} className="flex-1 flex flex-col justify-end" style={{ height: '100%' }}>
              {avg != null && (
                <p className="text-xs font-semibold text-center mb-1" style={{ color: avg >= 7 ? '#15803d' : avg >= 4 ? '#92400e' : '#b91c1c' }}>
                  {avg.toFixed(1)}
                </p>
              )}
              {barH > 0 ? (
                <div className={`w-full rounded ${barColor}`} style={{ height: `${barH}px` }}
                  title={`Avg ${avg?.toFixed(1)} (${count} inspections)`} />
              ) : (
                <div className="w-full border-t-2 border-dashed border-gray-200" />
              )}
            </div>
          )
        })}
      </div>
      <div className="flex gap-2 mt-2">
        {months.map(({ monthLabel, yearLabel }) => (
          <div key={`${monthLabel}-${yearLabel}`} className="flex-1 text-center">
            <p className="text-xs text-gray-500 font-medium">{monthLabel}</p>
            <p className="text-xs text-gray-400">{yearLabel}</p>
          </div>
        ))}
      </div>
    </div>
  )
}

type PopoverTarget =
  | { saId: string; type: 'stores' | 'overdue' | 'inspections' }
  | { saId: '__unguarded__'; type: 'stores' }
  | null

function StoreListModal({ title, stores, onClose }: { title: string; stores: { id: string; name: string }[]; onClose: () => void }) {
  return (
    <div
      // tap-ok: full-screen backdrop — click-anywhere-to-close, not a discrete tap target
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/30" onClick={onClose}>
      <div className="bg-white rounded-xl shadow-xl border border-gray-200 w-80 max-h-[70dvh] flex flex-col" onClick={e => e.stopPropagation()}>
        <div className="flex items-center justify-between px-4 py-3 border-b border-gray-100">
          <p className="text-sm font-semibold text-gray-800">{title}</p>
          <button type="button" onClick={onClose} className={`${TAP_MD} text-gray-400 hover:text-gray-600 text-lg leading-none`}>×</button>
        </div>
        <div className="overflow-y-auto p-3 space-y-1">
          {stores.length === 0
            ? <p className="text-xs text-gray-400 text-center py-4">None</p>
            : stores.map(s => (
                <div key={s.id} className="text-xs text-gray-700 px-2 py-1.5 rounded-lg bg-gray-50">{s.name}</div>
              ))
          }
        </div>
        <div className="px-4 py-2 border-t border-gray-100 text-right">
          <span className="text-xs text-gray-400">{stores.length} store{stores.length !== 1 ? 's' : ''}</span>
        </div>
      </div>
    </div>
  )
}

function SAActivityPanel({ records, employees, saStoreAssignments, stores, scopedStoreIds, clients, rangeLabel }: {
  records: FullInspectionRow[]
  employees: { id: string; full_name: string }[]
  saStoreAssignments: { sa_id: string; store_id: string }[]
  stores: { id: string; name: string; ds_count: number; ns_count: number; augment_count: number; client_id: string | null; has_authorized?: boolean }[]
  /** The stores a Store select / the page's store_id narrows the figures to; null = no narrowing (every assignment counts, even one
   *  to a store this list does not hold, which then shows by its id as before). Each SA's Assigned and Overdue follow it. */
  scopedStoreIds: ReadonlySet<string> | null
  clients: { id: string; name: string }[]
  /** describeInspectionRange of the selected range ("last 14d", "selected period", "since Oct 5, 2026", ...). */
  rangeLabel: string
}) {
  const [popover, setPopover] = useState<PopoverTarget>(null)

  const storeById = useMemo(() => Object.fromEntries(stores.map(s => [s.id, s])), [stores])

  // Assigned stores per SA
  const assignedBysa = useMemo(() => {
    const map: Record<string, Set<string>> = {}
    saStoreAssignments.forEach(a => {
      if (!map[a.sa_id]) map[a.sa_id] = new Set()
      map[a.sa_id].add(a.store_id)
    })
    return map
  }, [saStoreAssignments])

  // Unguarded = single-post detachments with zero authorized manhours,
  // scoped to clients that actually appear in the SA Activity grouping
  // above (McDo, Planet Sports, etc.). Without the client filter the
  // Unguarded list leaked in detachments from unrelated clients (e.g.
  // Megaworld) whose 0-manhours rows aren't really "unguarded posts"
  // from the SA-coverage perspective.
  const relevantClientIds = useMemo(() => {
    const ids = new Set<string>()
    saStoreAssignments.forEach(a => {
      const cid = storeById[a.store_id]?.client_id
      if (cid) ids.add(cid)
    })
    records.forEach(r => {
      if (!r.store_id) return
      const cid = storeById[r.store_id]?.client_id
      if (cid) ids.add(cid)
    })
    return ids
  }, [saStoreAssignments, records, storeById])

  // A detachment is "unguarded" when it has no authorized post today. The page passes has_authorized, decided per STORE
  // (CLAUDE.md invariant #3): the IDOF ledger for today when the store carries a PERMANENT IDOF (so an IDOF that nets to 0
  // is unguarded whatever its stale static counts say), otherwise the static ds_count/ns_count/augment_count plus the live
  // temporary delta. When it is absent (e.g. unit tests / older callers) we fall back to the static-only check.
  const unguardedStores = useMemo(() => {
    return stores.filter(s => {
      if (s.client_id == null || !relevantClientIds.has(s.client_id)) return false
      if (s.has_authorized !== undefined) return !s.has_authorized
      return (s.ds_count ?? 0) + (s.ns_count ?? 0) + (s.augment_count ?? 0) === 0
    })
  }, [stores, relevantClientIds])

  const statsBySa = useMemo(() => {
    const map: Record<string, { count: number; travelTotal: number; travelN: number; spentTotal: number; spentN: number; recentStores: Set<string> }> = {}
    // `records` is the server's row set for the selected range (by visit instant), so every row counts: no date check here.
    records.forEach(r => {
      // A report with no sa_id (the column allows it) is counted under the "No SA recorded" key, so the totals equal the list.
      const key = saActivityKey(r.sa_id)
      if (!map[key]) map[key] = { count: 0, travelTotal: 0, travelN: 0, spentTotal: 0, spentN: 0, recentStores: new Set() }
      map[key].count++
      if (r.store_id) map[key].recentStores.add(r.store_id)
      if (r.travel_time_mins != null) { map[key].travelTotal += r.travel_time_mins; map[key].travelN++ }
      if (r.time_spent_mins  != null) { map[key].spentTotal  += r.time_spent_mins;  map[key].spentN++  }
    })
    return map
  }, [records])

  // The roster plus one "No SA recorded" row, only when the rows hold a report with no SA.
  const people = useMemo(
    () => statsBySa[NO_SA_ID] ? [...employees, { id: NO_SA_ID, full_name: NO_SA_RECORDED }] : employees,
    [employees, statsBySa],
  )

  const rows = people.map(e => {
    const s = statsBySa[e.id]
    // The assignments inside the scope (a Store select / the page's store_id). With no scope they all count.
    const assigned = new Set([...(assignedBysa[e.id] ?? [])].filter(sid => !scopedStoreIds || scopedStoreIds.has(sid)))
    const recentStores = s?.recentStores ?? new Set<string>()
    const assignedList = [...assigned].map(sid => ({ id: sid, name: storeById[sid]?.name ?? sid })).sort((a, b) => a.name.localeCompare(b.name))
    // The same rule as the Overdue Stores card: this SA's assigned stores with no row from this SA.
    const overdueList  = overdueStoreIds({ scopedStoreIds: assigned, assignedStoreIds: assigned, rows: records.filter(r => saActivityKey(r.sa_id) === e.id) })
      .map(sid => ({ id: sid, name: storeById[sid]?.name ?? sid })).sort((a, b) => a.name.localeCompare(b.name))
    const inspectedList = [...recentStores].map(sid => ({ id: sid, name: storeById[sid]?.name ?? sid })).sort((a, b) => a.name.localeCompare(b.name))
    // Determine client from majority of assigned stores. When the SA has no
    // assignments (e.g. duplicate employee record without assignments rolled
    // over), fall back to the stores they actually inspected so they're
    // grouped under the right client instead of "Unassigned".
    const clientCounts: Record<string, number> = {}
    assigned.forEach(sid => { const cid = storeById[sid]?.client_id ?? '__none__'; clientCounts[cid] = (clientCounts[cid] ?? 0) + 1 })
    if (assigned.size === 0 && recentStores.size > 0) {
      recentStores.forEach(sid => { const cid = storeById[sid]?.client_id ?? '__none__'; clientCounts[cid] = (clientCounts[cid] ?? 0) + 1 })
    }
    const clientId = Object.entries(clientCounts).sort((a, b) => b[1] - a[1])[0]?.[0] ?? '__none__'
    return {
      id: e.id, name: e.full_name, clientId,
      count: s?.count ?? 0,
      avgTravel: s && s.travelN > 0 ? Math.round(s.travelTotal / s.travelN) : null,
      avgSpent:  s && s.spentN  > 0 ? Math.round(s.spentTotal  / s.spentN)  : null,
      assignedList, overdueList, inspectedList,
    }
  }).sort((a, b) => b.count - a.count)

  // Group by client
  const grouped = useMemo(() => {
    const groups: Record<string, typeof rows> = {}
    rows.forEach(r => {
      const key = r.clientId
      if (!groups[key]) groups[key] = []
      groups[key].push(r)
    })
    return groups
  }, [rows])

  // Client label lookup from actual clients list
  const clientLabelById = useMemo(() => Object.fromEntries(clients.map(c => [c.id, c.name])), [clients])

  // Determine group render order: client groups first (sorted by name), then unassigned
  const groupOrder = useMemo(() => {
    const clientIds = Object.keys(grouped).filter(k => k !== '__none__')
    clientIds.sort((a, b) => (clientLabelById[a] ?? a).localeCompare(clientLabelById[b] ?? b))
    if (grouped['__none__']?.length) clientIds.push('__none__')
    return clientIds
  }, [grouped, clientLabelById])

  const modalData = useMemo<{ title: string; stores: { id: string; name: string }[] } | null>(() => {
    if (!popover) return null
    if (popover.saId === '__unguarded__') return { title: 'Unguarded Posts', stores: unguardedStores }
    const sa = rows.find(r => r.id === popover.saId)
    if (!sa) return null
    if (popover.type === 'stores')      return { title: `${sa.name} — Assigned Stores`,  stores: sa.assignedList }
    if (popover.type === 'inspections') return { title: `${sa.name} — Stores Inspected (${rangeLabel})`, stores: sa.inspectedList }
    return { title: `${sa.name} — Overdue Stores`, stores: sa.overdueList }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [popover])

  function SaRow({ sa }: { sa: typeof rows[number] }) {
    const isZero = sa.count === 0
    return (
      <tr className={`border-b border-blue-50 transition-colors duration-150 ${isZero ? 'bg-red-50 hover:bg-red-100/60' : 'bg-white hover:bg-blue-50/50'}`}>
        <td className={`px-5 py-3 sticky left-0 z-10 ${isZero ? 'bg-red-50' : 'bg-white'}`}>
          <div className={`text-sm font-medium leading-snug ${isZero ? 'text-red-700' : 'text-slate-800'}`}>{sa.name}</div>
          {isZero && <div className="text-xs text-red-400 mt-0.5 font-medium">No inspections</div>}
        </td>
        <td className="px-4 py-3 text-center">
          {sa.count > 0 ? (
            <button
              type="button"
              onClick={() => setPopover({ saId: sa.id, type: 'inspections' })}
              className={`${TAP_ICON_MD} inline-flex items-center justify-center text-sm font-bold w-8 h-8 rounded-full transition-all duration-150 hover:scale-110 cursor-pointer ${
                sa.count >= 3 ? 'bg-green-100 text-green-700 hover:bg-green-200' : 'bg-blue-100 text-blue-700 hover:bg-blue-200'
              }`}
              title={`View the ${sa.inspectedList.length} store${sa.inspectedList.length === 1 ? '' : 's'} inspected`}
            >
              {sa.count}
            </button>
          ) : (
            <span className={`${TAP_ICON_MD} inline-flex items-center justify-center text-sm font-bold w-8 h-8 rounded-full bg-red-100 text-red-600`}>
              {sa.count}
            </span>
          )}
        </td>
        <td className="px-4 py-3 text-center">
          {sa.assignedList.length > 0 ? (
            <button type="button" onClick={() => setPopover({ saId: sa.id, type: 'overdue' })}
              className={`${TAP_ICON_MD} cursor-pointer inline-flex items-center justify-center text-xs font-bold w-8 h-8 rounded-full transition-all duration-150 hover:scale-110 ${
                sa.overdueList.length === 0 ? 'bg-green-100 text-green-700 hover:bg-green-200'
                : sa.overdueList.length <= 2 ? 'bg-amber-100 text-amber-700 hover:bg-amber-200'
                : 'bg-red-100 text-red-600 hover:bg-red-200'
              }`}>{sa.overdueList.length}</button>
          ) : <span className="text-slate-200">—</span>}
        </td>
        <td className="px-4 py-3 text-center">
          {sa.assignedList.length > 0
            ? <button type="button" onClick={() => setPopover({ saId: sa.id, type: 'stores' })}
                className={`${TAP_MD} text-sm font-bold text-blue-700 hover:text-blue-900 cursor-pointer transition-colors duration-150 hover:underline underline-offset-2`}>
                {sa.assignedList.length}
              </button>
            : <span className="text-slate-200">—</span>}
        </td>
        <td className="px-4 py-3 text-center text-sm text-slate-600">
          {sa.avgTravel != null ? <span className="font-medium">{sa.avgTravel}<span className="text-slate-400 font-normal"> min</span></span> : <span className="text-slate-200">—</span>}
        </td>
        <td className="px-4 py-3 text-center text-sm text-slate-600">
          {sa.avgSpent != null ? <span className="font-medium">{sa.avgSpent}<span className="text-slate-400 font-normal"> min</span></span> : <span className="text-slate-200">—</span>}
        </td>
      </tr>
    )
  }

  return (
    <>
      {modalData && <StoreListModal title={modalData.title} stores={modalData.stores} onClose={() => setPopover(null)} />}
      <div className="bg-white rounded-xl border border-blue-100 overflow-hidden shadow-sm overflow-x-auto">
        <table className="w-full text-sm min-w-[560px]">
          <thead>
            <tr style={{ backgroundColor: '#0F172A' }} className="text-white">
              <th className="text-left px-5 py-4 text-xs font-bold uppercase tracking-widest sticky left-0 z-20" style={{ backgroundColor: '#0F172A' }}>Security Assistant</th>
              <th className="text-center px-4 py-4 text-xs font-bold uppercase tracking-widest">Inspections</th>
              <th className="text-center px-4 py-4 text-xs font-bold uppercase tracking-widest">Overdue</th>
              <th className="text-center px-4 py-4 text-xs font-bold uppercase tracking-widest">Stores</th>
              <th className="text-center px-4 py-4 text-xs font-bold uppercase tracking-widest">Avg Travel</th>
              <th className="text-center px-4 py-4 text-xs font-bold uppercase tracking-widest">Avg In-Store</th>
            </tr>
          </thead>
          <tbody>
            {groupOrder.map(clientId => {
              const groupRows = grouped[clientId] ?? []
              const label = clientId === '__none__' ? 'Unassigned' : (clientLabelById[clientId] ?? clientId)
              const totalInspections = groupRows.reduce((s, r) => s + r.count, 0)
              const travelRows = groupRows.filter(r => r.avgTravel != null)
              const avgTravelTotal = travelRows.length > 0 ? Math.round(travelRows.reduce((s, r) => s + r.avgTravel!, 0) / travelRows.length) : null
              const spentRows = groupRows.filter(r => r.avgSpent != null)
              const avgSpentTotal = spentRows.length > 0 ? Math.round(spentRows.reduce((s, r) => s + r.avgSpent!, 0) / spentRows.length) : null
              const totalStores = groupRows.reduce((s, r) => s + r.assignedList.length, 0)
              const totalOverdue = groupRows.reduce((s, r) => s + r.overdueList.length, 0)
              return (
                <Fragment key={clientId}>
                  {/* Client section header */}
                  <tr style={{ backgroundColor: '#1D4ED8' }}>
                    <td colSpan={6} className="px-5 py-3">
                      <span className="text-sm font-bold text-white uppercase tracking-widest">{label}</span>
                    </td>
                  </tr>
                  {groupRows.map(sa => <SaRow key={sa.id} sa={sa} />)}
                  {/* Subtotal row — high contrast dark bar */}
                  <tr style={{ backgroundColor: '#1E3A8A' }}>
                    <td className="px-5 py-3 sticky left-0 z-10" style={{ backgroundColor: '#1E3A8A' }}>
                      <span className="text-xs font-bold text-blue-200 uppercase tracking-widest">Sub Total</span>
                    </td>
                    <td className="px-4 py-3 text-center">
                      <span className="inline-flex items-center justify-center text-sm font-bold w-8 h-8 rounded-full bg-white/20 text-white">{totalInspections}</span>
                    </td>
                    <td className="px-4 py-3 text-center">
                      <span className={`inline-flex items-center justify-center text-xs font-bold w-8 h-8 rounded-full ${
                        totalOverdue === 0 ? 'bg-green-400/30 text-green-200'
                        : totalOverdue <= 5 ? 'bg-amber-400/30 text-amber-200'
                        : 'bg-red-400/30 text-red-200'
                      }`}>{totalOverdue}</span>
                    </td>
                    <td className="px-4 py-3 text-center text-sm font-bold text-white">{totalStores}</td>
                    <td className="px-4 py-3 text-center">
                      {avgTravelTotal != null
                        ? <span className="text-sm font-bold text-white">{avgTravelTotal}<span className="text-blue-300 font-normal text-xs"> min</span></span>
                        : <span className="text-blue-400">—</span>}
                    </td>
                    <td className="px-4 py-3 text-center">
                      {avgSpentTotal != null
                        ? <span className="text-sm font-bold text-white">{avgSpentTotal}<span className="text-blue-300 font-normal text-xs"> min</span></span>
                        : <span className="text-blue-400">—</span>}
                    </td>
                  </tr>
                </Fragment>
              )
            })}

            {people.length === 0 && (
              <tr><td colSpan={6} className="px-4 py-6 text-center text-gray-400 text-xs">No SAs found.</td></tr>
            )}
          </tbody>
        </table>
      </div>

      {/* Unguarded Post — separate table */}
      {unguardedStores.length > 0 && (
        <div className="bg-white rounded-xl border border-amber-200 overflow-hidden shadow-sm mt-3">
          <table className="w-full text-sm">
            <thead>
              <tr style={{ backgroundColor: '#92400E' }} className="text-white">
                <th className="text-left px-5 py-3 text-xs font-bold uppercase tracking-widest">Unguarded Post</th>
                <th className="text-center px-4 py-3 text-xs font-bold uppercase tracking-widest">Stores</th>
                <th className="text-center px-4 py-3 text-xs font-bold uppercase tracking-widest">Overdue</th>
              </tr>
            </thead>
            <tbody>
              <tr className="bg-amber-50/60 hover:bg-amber-100/50 transition-colors duration-150">
                <td className="px-5 py-3 text-sm font-medium text-amber-800">No authorized manhours</td>
                <td className="px-4 py-3 text-center">
                  <button type="button" onClick={() => setPopover({ saId: '__unguarded__', type: 'stores' })}
                    className={`${TAP_MD} text-sm font-bold text-amber-700 hover:text-amber-900 cursor-pointer hover:underline underline-offset-2 transition-colors duration-150`}>
                    {unguardedStores.length}
                  </button>
                </td>
                <td className="px-4 py-3 text-center">
                  <span className="inline-flex items-center justify-center text-xs font-bold w-8 h-8 rounded-full bg-amber-100 text-amber-700">All</span>
                </td>
              </tr>
            </tbody>
          </table>
        </div>
      )}
    </>
  )
}

function ComplianceHeatmap({ records, rangeLabel, brand }: { records: FullInspectionRow[]; rangeLabel: string; brand: SpInspectionBrand }) {
  const heading = `Compliance Heatmap (${rangeLabel})`
  if (records.length === 0) {
    return (
      <div className="bg-white rounded-xl border border-gray-200 p-5">
        <p className="text-xs font-semibold text-gray-500 uppercase tracking-wide mb-3">{heading}</p>
        <p className="text-sm text-gray-500">No inspections in this range ({rangeLabel}).</p>
      </div>
    )
  }

  const items = CHECKLIST_ITEMS.map(item => {
    const pct = records.filter(r => r[item.key]).length / records.length * 100
    return { ...item, label: spCheckLabel(item.key, brand, item.label), pct }
  })

  function cellColor(pct: number) {
    if (pct >= 80) return 'bg-green-100 text-green-800'
    if (pct >= 50) return 'bg-amber-100 text-amber-800'
    return 'bg-red-100 text-red-800'
  }

  return (
    <div className="bg-white rounded-xl border border-gray-200 p-5">
      <p className="text-xs font-semibold text-gray-500 uppercase tracking-wide mb-3">{heading}</p>
      <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-7 gap-2">
        {items.map(item => (
          <div key={item.key} className={`rounded-lg p-2 text-center ${cellColor(item.pct)}`}>
            <p className="text-xs font-medium leading-tight">{item.label}</p>
            <p className="text-base font-bold mt-1">{Math.round(item.pct)}%</p>
          </div>
        ))}
      </div>
      <div className="flex items-center gap-4 mt-3">
        <div className="flex items-center gap-1.5"><span className="w-3 h-3 rounded bg-green-200 inline-block" /><span className="text-xs text-gray-500">≥80% compliant</span></div>
        <div className="flex items-center gap-1.5"><span className="w-3 h-3 rounded bg-amber-200 inline-block" /><span className="text-xs text-gray-500">50–79%</span></div>
        <div className="flex items-center gap-1.5"><span className="w-3 h-3 rounded bg-red-200 inline-block" /><span className="text-xs text-gray-500">&lt;50%</span></div>
      </div>
    </div>
  )
}

export default function InspectionDashboard({ allRecords, isElevated, stores, clients, employees, saStoreAssignments, viewUrlPrefix, isAdmin = false, currentUserId, softDelete = softDeleteInspections, trashTab = 'inspection', auditResource = 'sa_inspection', liveShareIds, monthlyScores, brand = 'mcdonalds', range, baselineRange, urlFilters = {}, scopeStoreId, today }: Props) {
  const router = useRouter()
  const safeRefresh = useSafeRefresh()
  const pathname = usePathname()
  const [isBulk, startBulk] = useTransition()
  // The range lives in the URL and the server reads it (h22: server-read params are written by navigation). Pending while the new
  // rows load; the previous rows stay on screen until they arrive.
  const [isRangePending, startRange] = useTransition()
  // Bulk-delete dialog: ids are captured at click time (the count in the title is the array
  // sent to the action) and kept in their own state, with `open` driven separately so the
  // copy does not blank during the close animation.
  const [bulkIds, setBulkIds] = useState<string[]>([])
  const [bulkOpen, setBulkOpen] = useState(false)
  const [search, setSearch] = useState('')
  const [storeFilter, setStoreFilter] = useState('')
  const [saFilter, setSaFilter] = useState('')
  // The picked SA's name, remembered client-side: after a range change the SA can have no rows left and drop out of the options, and
  // the filter would then stay active with nothing in the select to show it (and the table silently empty).
  const [saNames, setSaNames] = useState<Record<string, string>>({})
  const dateFrom = range.start
  const dateTo = range.end
  const rangeLabel = describeInspectionRange(dateFrom, dateTo, today)
  function changeRange(start: string, end: string) {
    startRange(() => { router.push(inspectionRangeHref(pathname, urlFilters, { start, end })) })
  }
  function clearRange() {
    startRange(() => { router.push(inspectionRangeHref(pathname, urlFilters, null)) })
  }
  const [view, changeView] = useTableView('ewInspectionView')
  // Search, store and SA stay client-side over the loaded rows; the date range is the server's (allRecords is already the range).
  const filtered = useMemo(() => {
    const q = search.toLowerCase().trim()
    return allRecords.filter(r => {
      if (storeFilter && r.stores?.name !== storeFilter) return false
      if (saFilter && r.sa_id !== saFilter) return false
      if (q) {
        return (
          (r.stores?.name ?? '').toLowerCase().includes(q) ||
          (r.guard_name ?? '').toLowerCase().includes(q) ||
          (r.security_assistants?.full_name ?? '').toLowerCase().includes(q) ||
          (r.inspection_ref ?? '').toLowerCase().includes(q)
        )
      }
      return true
    })
  }, [allRecords, search, storeFilter, saFilter])

  const isFiltered = !!(search || storeFilter || saFilter
    || dateFrom !== baselineRange.start || dateTo !== baselineRange.end)

  // The SAs SA Activity and the SA select show: the page's roster plus anyone with a report in the range (a resigned SA's reports
  // are in the list and CSV, so they must be in SA Activity too).
  const saRoster = useMemo(() => mergeSaRoster(employees, allRecords), [employees, allRecords])
  const saOptions = useMemo(() => saSelectOptions(saRoster, saFilter, saNames[saFilter]), [saRoster, saFilter, saNames])

  // Stats follow the active filter set (Store + SA + search; the date range is the server's) so selecting an SA at the top updates
  // the stat cards, heatmap, and SA Activity panel together.
  const recentCount = filtered.length

  // Overdue Stores = a store with NO row in `filtered` (the selected range, complete from the server, narrowed by Store, SA and
  // search), the same rows SA Activity gets. The stores considered are the Store select's (else the page's) and, with an SA selected,
  // only that SA's assignments (an SA with none has no eligible store), so the card equals that SA's Overdue column. For a
  // non-elevated viewer it means no visit in their own submissions. With a store_id in the URL only that store has loaded rows, so it
  // is the only store the figures can speak for.
  const scopedStores = useMemo(
    () => storeFilter ? stores.filter(s => s.name === storeFilter) : stores,
    [stores, storeFilter],
  )
  const overdueUniverse = useMemo(
    () => scopeStoreId ? scopedStores.filter(s => s.id === scopeStoreId) : scopedStores,
    [scopedStores, scopeStoreId],
  )
  // Null (no narrowing) unless a Store is selected or the page has a store_id: SA Activity then keeps every assignment as before.
  const scopedStoreIds = useMemo(
    () => storeFilter || scopeStoreId ? new Set(overdueUniverse.map(s => s.id)) : null,
    [storeFilter, scopeStoreId, overdueUniverse],
  )
  // The SA select, or the SA a duty link put in the URL: the loaded rows are already only that SA's, so the card speaks for their stores.
  const overdueSaId = saFilter || urlFilters?.sa_id
  const overdueCount = useMemo(() => overdueStoreIds({
    scopedStoreIds: overdueUniverse.map(s => s.id),
    assignedStoreIds: overdueSaId ? saStoreAssignments.filter(a => a.sa_id === overdueSaId).map(a => a.store_id) : undefined,
    rows: filtered,
  }).length, [overdueUniverse, overdueSaId, saStoreAssignments, filtered])

  const scores = filtered.map(r => r.overall_score).filter((v): v is number => v != null)
  const avgScore = scores.length > 0
    ? Math.round(scores.reduce((a, b) => a + b, 0) / scores.length * 10) / 10
    : null

  // Row-selection: only rows the current user can delete (admin OR owner).
  const isDeletable = (r: FullInspectionRow) => isAdmin || r.submitted_by === currentUserId
  const deletableIds = useMemo(() => filtered.filter(isDeletable).map(r => r.id), [filtered, isAdmin, currentUserId])
  const hasAnyDeletable = deletableIds.length > 0
  const sel = useRowSelection(deletableIds)

  function handleBulkDelete() {
    const ids = Array.from(sel.selected)
    if (ids.length === 0) return
    setBulkIds(ids)
    setBulkOpen(true)
  }

  function runBulkDelete() {
    const ids = bulkIds
    startBulk(async () => {
      try {
        const res = await softDelete(ids)
        // The action returned (ok or a returned error): the server answered, so a stale connection-lost toast goes (h34).
        const owed = noteServerReached()
        if (!res.ok) {
          toast.error(res.error ?? 'Delete failed')
          if (owed) await safeRefresh({ startTransition: startBulk }) // a returned error revalidated nothing: run the owed recovery refresh
          return
        }
        sel.clear()
        const extra = res.skipped ? ` (${res.skipped} skipped — not yours)` : ''
        if (res.count === 0) {
          // Nothing was trashed (every row was someone else's, or already gone).
          toast.info(`Nothing moved to Trash${extra}`)
          // Awaited inside startBulk: the bulk lock (isBulk) holds until the refreshed rows land, so a second bulk action cannot act on the deleted rows.
          await safeRefresh({ startTransition: startBulk })
          return
        }
        toast.success(`${res.count} moved to Trash${extra}.`, {
          duration: 6000,
          action: { label: 'View Trash', onClick: () => router.push(`/dashboard/admin/reports-trash?tab=${trashTab}`) },
          cancel: { label: 'View audit log', onClick: () => router.push(`/dashboard/admin/audit-log?resource=${auditResource}:`) },
        })
        await safeRefresh({ startTransition: startBulk })
      } catch (e) {
        if (isNextRedirect(e)) return
        addBreadcrumbLazy('action.rejected', 'inspection-dashboard:bulk-delete')
        // The call rejected, so the delete may have landed: the table renders from props, so one refresh shows the truth.
        toast.error(actionFailureText(e, maybeDoneText('Delete', 'in Trash')))
        if (!isSignedOutRejection(e)) await safeRefresh({ startTransition: startBulk })
      } finally {
        setBulkOpen(false)
      }
    })
  }

  return (
    <div className="space-y-6">

      {/* Top filter card — period + Store + SA, all drive every stat card,
          panel, heatmap, and table below */}
      <div className="bg-white rounded-xl border border-gray-200 p-3 sm:p-4 space-y-3">
        <PeriodFilterChips
          periodStart={dateFrom}
          periodEnd={dateTo}
          onChange={changeRange}
          isPending={isRangePending}
          allStart={inspectionLookbackStart(today)}
          allLabel="Last 12 months"
          allowOpenBounds="end"
          today={today}
        />
        <p className="text-xs text-gray-500">Dates follow the visit date. Older reports with no visit date use the date they were filed.</p>
        <div className="flex flex-wrap items-center gap-2">
          <select value={storeFilter} onChange={e => setStoreFilter(e.target.value)}
            className={`${TAP_SELECT_MD} text-base md:text-sm border border-gray-300 rounded-lg px-3 py-2 focus:outline-none focus:ring-2 focus:ring-blue-500 bg-white min-w-48`}>
            <option value="">All Stores / Detachments</option>
            {stores.map(s => <option key={s.id} value={s.name}>{s.name}</option>)}
          </select>
          <select value={saFilter} onChange={e => {
            const id = e.target.value
            setSaFilter(id)
            const name = saOptions.find(o => o.id === id)?.label
            if (id && name) setSaNames(prev => ({ ...prev, [id]: name }))
          }}
            className={`${TAP_SELECT_MD} text-base md:text-sm border border-gray-300 rounded-lg px-3 py-2 focus:outline-none focus:ring-2 focus:ring-blue-500 bg-white min-w-48`}>
            <option value="">All Security Assistants</option>
            {saOptions.map(o => <option key={o.id} value={o.id}>{o.label}</option>)}
          </select>
        </div>
      </div>

      {/* Summary Cards (follow active filters) */}
      <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
        <StatCard label="Total Inspections" value={filtered.length} color="bg-gray-50 border-gray-200 text-gray-800" />
        <StatCard label="Avg Score" value={avgScore != null ? avgScore.toFixed(1) : '—'} color={scoreCardColor(avgScore)} />
        <StatCard label="Inspected (in period)" value={recentCount} color="bg-blue-50 border-blue-200 text-blue-900" />
        <StatCard label="Overdue Stores" value={overdueCount} color={overdueCount > 0 ? 'bg-red-50 border-red-200 text-red-900' : 'bg-green-50 border-green-200 text-green-900'} />
      </div>

      {/* SA Activity + Store Coverage — elevated only */}
      {isElevated && (
        <div className="bg-white rounded-xl border border-gray-200 p-5 space-y-4">
          <p className="text-xs font-semibold text-gray-500 uppercase tracking-wide">SA Activity & Store Coverage</p>
          <SAActivityPanel records={filtered} employees={saRoster} saStoreAssignments={saStoreAssignments} stores={scopedStores} scopedStoreIds={scopedStoreIds} clients={clients} rangeLabel={rangeLabel} />
        </div>
      )}

      {/* Score Trend Chart (always shows last 6 months, whatever the range; server monthly averages by visit month) */}
      <TrendChart today={today} monthlyScores={monthlyScores} />

      {/* Compliance Heatmap — follows the active filters */}
      <ComplianceHeatmap records={filtered} rangeLabel={rangeLabel} brand={brand} />

      {/* Filter Bar — search + clear all + export (Store/SA selects moved up) */}
      <div className="bg-white rounded-xl border border-gray-200 p-4 space-y-3">
        <div className="flex flex-wrap items-center gap-2">
          <div className="relative flex-1 min-w-48">
            <svg className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-gray-400" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
              <path strokeLinecap="round" strokeLinejoin="round" d="M21 21l-4.35-4.35M17 11A6 6 0 1 1 5 11a6 6 0 0 1 12 0z" />
            </svg>
            <input type="text" placeholder="Search store, guard, SA, or ref…"
              value={search} onChange={e => setSearch(e.target.value)}
              className={`${TAP_MD} w-full pl-9 pr-3 py-2 text-base md:text-sm border border-gray-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-blue-500`} />
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {isFiltered && (
            <button type="button" onClick={() => { setSearch(''); setStoreFilter(''); setSaFilter(''); clearRange() }}
              className={`${TAP_MD} text-sm text-gray-500 hover:text-gray-800 px-2 py-2 rounded-lg hover:bg-gray-100 transition-colors`}>
              Clear all
            </button>
          )}

          <button type="button" onClick={() => exportCSV(filtered, dateFrom, dateTo, today)}
            className={`${TAP_MD} ml-auto flex items-center gap-1.5 text-sm text-gray-600 border border-gray-300 rounded-lg px-3 py-2 hover:bg-gray-50 transition-colors`}>
            <svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
              <path strokeLinecap="round" strokeLinejoin="round" d="M4 16v1a3 3 0 003 3h10a3 3 0 003-3v-1m-4-4l-4 4m0 0l-4-4m4 4V4" />
            </svg>
            Export CSV {isFiltered && <span className="text-xs text-blue-600 font-semibold">({filtered.length})</span>}
          </button>
        </div>
      </div>

      {/* Inspections Table */}
      <div>
        <div className="flex items-center gap-2 mb-2">
          <span className="w-2.5 h-2.5 rounded-full flex-shrink-0 bg-blue-500" />
          <h2 className="text-sm font-semibold text-gray-800">
            All Inspections
            <span className="ml-1.5 text-xs font-normal rounded-full px-2 py-0.5 bg-blue-50 border border-blue-200 text-blue-700">
              {filtered.length}
            </span>
          </h2>
          <div className="ml-auto">
            <ViewToggle view={view} onChange={changeView} />
          </div>
        </div>
        <InspectionTable
          rows={filtered}
          isElevated={isElevated}
          view={view}
          viewUrlPrefix={viewUrlPrefix}
          selectable={hasAnyDeletable}
          isRowSelectable={isDeletable as (row: InspectionRow) => boolean}
          isSelected={sel.isSelected}
          onToggle={(id, opts) => { if (isDeletable(filtered.find(r => r.id === id)!)) sel.toggle(id, opts) }}
          onTogglePage={sel.togglePage}
          liveShareIds={liveShareIds}
        />
        {hasAnyDeletable && sel.count > 0 && (() => {
          const actions: BulkBarAction[] = [
            {
              key: 'delete',
              label: 'Delete',
              tone: 'danger',
              onClick: handleBulkDelete,
              disabled: isBulk,
            },
          ]
          return (
            <BulkBar
              count={sel.count}
              actions={actions}
              onClear={sel.clear}
            />
          )
        })()}
      </div>

      <ConfirmActionDialog
        open={bulkOpen}
        onOpenChange={setBulkOpen}
        title={`Delete ${bulkIds.length} inspection${bulkIds.length > 1 ? 's' : ''}?`}
        description="They move to Trash — a super-admin can restore them."
        confirmLabel="Delete"
        pendingLabel="Deleting…"
        pending={isBulk}
        onConfirm={runBulkDelete}
      />
    </div>
  )
}
