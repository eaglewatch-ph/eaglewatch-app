'use client'
// SA workload table (spec §4) — replaces the "Stores per SA" chips. Sortable,
// paginated (?wpage, SHALLOW — the server never reads it), phone cards below md.
// Row click filters the store list to that SA (click the active row to clear);
// "View" opens the existing per-SA drawer.
import { useEffect, useMemo, useRef, useState } from 'react'
import { ChevronDown, ChevronUp, Eye, Users } from 'lucide-react'
import { useUrlParams } from '@/lib/use-url-params'
import TablePagination from '@/components/tables/TablePagination'
import MobileCard from '@/components/cards/MobileCard'
import { sortSaWorkload, type SaWorkload, type SaWorkloadSortKey } from '@/lib/store-shifts/sa-workload'
import { ownedSubset, paginate, parsePageParam, writePageParam, WORKLOAD_PAGE_KEY } from '@/lib/store-shifts/list-url-state'
import { TAP_ICON_MD, TAP_MD } from '@/lib/ui/tap-target'
import { SectionCard } from './SectionCard'

const PAGE_SIZE = 10
const OWNED = [WORKLOAD_PAGE_KEY] as const
const fmt = (n: number) => n.toLocaleString('en-PH', { maximumFractionDigits: 2 })

export function SaWorkloadTable({
  rows, activeSa, onFilter, onView, manHours, showNight,
}: {
  rows: SaWorkload[]
  /** current store-list SA filter value ('all' | name | 'none') */
  activeSa: string
  onFilter: (value: string) => void
  onView: (sa: string | null) => void
  manHours: 'sched' | 'auth'
  showNight: boolean
}) {
  const { readParams, writeParams } = useUrlParams()
  const [page, setPage] = useState(() => parsePageParam(readParams(), WORKLOAD_PAGE_KEY))
  const lastOwnedRef = useRef(ownedSubset(readParams(), OWNED))
  useEffect(() => {
    const sp = readParams()
    const owned = ownedSubset(sp, OWNED)
    if (owned === lastOwnedRef.current) return
    lastOwnedRef.current = owned
    setPage(parsePageParam(sp, WORKLOAD_PAGE_KEY))
  }, [readParams])
  function goTo(n: number) {
    writeParams((sp) => { writePageParam(sp, WORKLOAD_PAGE_KEY, n); lastOwnedRef.current = ownedSubset(sp, OWNED) }, { shallow: true })
    setPage(n)
  }

  const [sortKey, setSortKey] = useState<SaWorkloadSortKey>('stores')
  const [sortDir, setSortDir] = useState<1 | -1>(-1)
  const sorted = useMemo(() => sortSaWorkload(rows, sortKey, sortDir), [rows, sortKey, sortDir])
  const { slice, safePage, pageCount, start } = paginate(sorted, page, PAGE_SIZE)
  const maxStores = Math.max(1, ...rows.map((r) => r.stores))
  const mhKey = manHours === 'sched' ? 'schedManHours' : 'authManHours'

  const cols: { key: SaWorkloadSortKey; label: string; hide?: boolean }[] = [
    { key: 'sa', label: 'SA' },
    { key: 'stores', label: 'Stores' },
    { key: 'dayShifts', label: 'Day' },
    { key: 'nightShifts', label: 'Night', hide: !showNight },
    { key: mhKey, label: manHours === 'sched' ? 'Sched. man-hrs/day' : 'Auth. man-hrs/day' },
    { key: 'relievers', label: 'Relievers' },
    { key: 'vacancies', label: 'Vacancies' },
    { key: 'dqCount', label: 'DQ' },
  ]
  const visible = cols.filter((c) => !c.hide)
  function sortBy(k: SaWorkloadSortKey) {
    if (k === sortKey) setSortDir((d) => (d === 1 ? -1 : 1))
    else { setSortKey(k); setSortDir(k === 'sa' ? 1 : -1) }
    // Raw page: an out-of-range URL page is clamped for display (safePage) but still needs resetting.
    if (page !== 1) goTo(1)
  }
  const valueOf = (w: SaWorkload, k: SaWorkloadSortKey) => (k === 'sa' ? (w.sa ?? 'No SA assigned') : fmt(w[k]))
  const filterValue = (w: SaWorkload) => w.sa ?? 'none'
  const toggle = (w: SaWorkload) => onFilter(activeSa === filterValue(w) ? 'all' : filterValue(w))

  if (rows.length === 0) return null
  return (
    <SectionCard
      icon={Users}
      title="SA workload"
      hint="Workload per Security Assistant — click a row to filter the store list below. A store with both a day and a night SA counts under both."
    >
      {/* `relative` keeps the sr-only header label inside this scroller: an
          absolute child escapes an unpositioned scroller and widens the page
          (the supervisors-portal TabBadge bug, 2026-10-06). */}
      <div className="relative hidden overflow-x-auto md:block print:hidden">
        <table className="min-w-full text-sm">
          <thead>
            <tr className="bg-gray-50 text-gray-600">
              {visible.map((c) => (
                <th key={c.key} scope="col" className={`px-3 py-2 font-semibold ${c.key === 'sa' ? 'text-left' : 'text-right'}`} aria-sort={sortKey === c.key ? (sortDir === 1 ? 'ascending' : 'descending') : 'none'}>
                  {/* tap-ok: desktop-only dense table (hidden below md) — the phone gets the card list below */}
                  <button type="button" onClick={() => sortBy(c.key)} className="inline-flex items-center gap-0.5 hover:text-gray-900">
                    {c.label}
                    {sortKey === c.key ? (sortDir === 1 ? <ChevronUp className="size-3.5" aria-hidden="true" /> : <ChevronDown className="size-3.5" aria-hidden="true" />) : null}
                  </button>
                </th>
              ))}
              <th scope="col" className="px-3 py-2 text-left font-semibold">Workload</th>
              <th scope="col" className="px-3 py-2"><span className="sr-only">Actions</span></th>
            </tr>
          </thead>
          <tbody>
            {slice.map((w) => {
              const isActive = activeSa === filterValue(w)
              // tap-ok: the <tr> below is a desktop-only dense table row (hidden below md) — the phone gets the card list
              return (
                <tr
                  key={filterValue(w)}
                  tabIndex={0}
                  role="button"
                  aria-pressed={isActive}
                  aria-label={isActive ? 'Clear SA filter' : `Filter store list to ${w.sa ?? 'unassigned stores'}`}
                  onClick={() => toggle(w)}
                  onKeyDown={(e) => {
                    if (e.key !== 'Enter' && e.key !== ' ') return
                    if ((e.target as HTMLElement).closest('button')) return
                    e.preventDefault(); toggle(w)
                  }}
                  className={`cursor-pointer border-t border-gray-100 transition-colors hover:bg-blue-50/50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-blue-500 ${isActive ? 'bg-blue-50' : ''}`}
                >
                  {visible.map((c) => (
                    <td key={c.key} className={`px-3 py-2 tabular-nums ${c.key === 'sa' ? 'text-left font-medium text-gray-900' : 'text-right text-gray-700'} ${c.key === 'vacancies' && w.vacancies > 0 ? 'text-red-700' : ''}`}>
                      {valueOf(w, c.key)}
                    </td>
                  ))}
                  <td className="w-32 px-3 py-2" aria-hidden="true">
                    <div className="h-1.5 rounded-full bg-gray-100">
                      <div className="h-1.5 rounded-full bg-blue-500" style={{ width: `${(w.stores / maxStores) * 100}%` }} />
                    </div>
                  </td>
                  <td className="px-3 py-2 text-right">
                    {/* tap-ok: desktop-only dense table (hidden below md) — the phone card has its own 44px View button */}
                    <button
                      type="button"
                      onClick={(e) => { e.stopPropagation(); onView(w.sa) }}
                      title={`View ${w.sa ?? 'No SA assigned'}'s stores`}
                      className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-xs text-blue-700 hover:bg-blue-50"
                    >
                      <Eye className="size-3.5" aria-hidden="true" /> View
                    </button>
                  </td>
                </tr>
              )
            })}
          </tbody>
        </table>
      </div>
      <div className="space-y-2 p-3 md:hidden print:hidden">
        {slice.map((w) => {
          const isActive = activeSa === filterValue(w)
          return (
            <MobileCard
              key={filterValue(w)}
              rowId={filterValue(w)}
              // The active SA gets the same blue highlight as the desktop row (the Filter/Clear button carries aria-pressed).
              focused={isActive}
              primary={w.sa ?? 'No SA assigned'}
              secondary={<span className="tabular-nums text-gray-600">{w.stores} store{w.stores === 1 ? '' : 's'}</span>}
              body={
                <p className="mt-1 text-gray-600 tabular-nums">
                  Day {w.dayShifts}{showNight ? ` · Night ${w.nightShifts}` : ''} · {fmt(w[mhKey])} man-hrs · {fmt(w.relievers)} relievers
                  {w.vacancies > 0 && <span className="text-red-700"> · {w.vacancies} vac</span>}
                  {w.dqCount > 0 && <span className="text-amber-700"> · {w.dqCount} dq</span>}
                </p>
              }
              footer={
                <div className="flex gap-2">
                  <button type="button" aria-pressed={isActive} onClick={() => toggle(w)} className={`${TAP_MD} rounded-md border px-3 text-xs ${isActive ? 'border-blue-400 bg-blue-50 text-blue-800' : 'border-gray-200 text-gray-700'}`}>
                    {isActive ? 'Clear filter' : 'Filter list'}
                  </button>
                  <button type="button" onClick={() => onView(w.sa)} aria-label={`View ${w.sa ?? 'No SA assigned'}'s stores`} className={`${TAP_ICON_MD} inline-flex items-center justify-center rounded-md border border-gray-200 text-gray-600`}>
                    <Eye className="size-4" aria-hidden="true" />
                  </button>
                </div>
              }
            />
          )
        })}
      </div>
      <div className="border-t border-gray-100 px-4 pb-3 print:hidden">
        <TablePagination page={safePage} setPage={goTo} pageSize={PAGE_SIZE} setPageSize={() => {}} totalPages={pageCount} totalRows={sorted.length} start={start} pageSizeOptions={null} />
      </div>
      {/* On paper the paginated table / cards above are hidden and this prints
          instead: every SA row in the on-screen sort order, no controls (same
          pattern as StorePrintTable on the store list). */}
      <div className="store-print hidden p-3 text-black print:block [print-color-adjust:exact]">
        <table className="w-full border-collapse text-[8.5px] leading-snug">
          <thead className="table-header-group">
            <tr>
              {visible.map((c) => (
                <th key={c.key} scope="col" className={`border border-black bg-gray-200 px-1 py-0.5 ${c.key === 'sa' ? 'text-left' : 'text-right'}`}>{c.label}</th>
              ))}
            </tr>
          </thead>
          <tbody>
            {sorted.map((w) => (
              <tr key={filterValue(w)} className="break-inside-avoid">
                {visible.map((c) => (
                  <td key={c.key} className={`border border-black px-1 py-0.5 tabular-nums ${c.key === 'sa' ? 'text-left font-semibold' : 'text-right'}`}>{valueOf(w, c.key)}</td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </SectionCard>
  )
}
