// app/dashboard/admin/deployment/accessibility/SubmissionsTabClient.tsx
//
// The Accessibility "All submissions" tab: two sections (Updated their details, Confirmed nothing changed), each a Panel holding a ResponsiveTable and
// its server pager (real prevHref / nextHref, no window cap). A section whose read failed says so instead of showing an empty list. The metric
// strip and tabs belong to page.tsx.

'use client'

import { useCallback, useRef } from 'react'
import { useRouter } from 'next/navigation'
import ExportCsvButton from '@/components/admin/queue-page/ExportCsvButton'
import PaginationFooter from '@/components/admin/queue-page/PaginationFooter'
import ResultSummary from '@/components/admin/queue-page/ResultSummary'
import type { SectionPayload } from '@/components/admin/queue-page/types'
import ResponsiveTable from '@/components/cards/responsive-table'
import MobileSort from '@/components/tables/MobileSortSelect'
import { Alert, AlertDescription } from '@/components/ui/alert'
import { EmptyState } from '@/components/ui/empty-state'
import { Input } from '@/components/ui/input'
import { LoadFailedAlert } from '@/components/ui/load-failed-alert'
import { SUBMISSIONS_PAGE_SIZE } from '@/lib/accessibility/config'
import { SUBMISSION_OVER_CAP_NOTICE, CHECK_FILTERS, CHECK_FILTER_LABELS, normalizeCheckFilter, type CheckFilter } from '@/lib/accessibility/submission-filters'
import { useUrlParams } from '@/lib/use-url-params'
import type { SortState } from '@/lib/queue-page/sort'
import type { SubmissionRow } from '@/lib/accessibility/loader'
import { TAP_MD, TAP_SELECT_MD } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'
import { SUBMISSION_SORT_OPTIONS, submissionColumnsFor, submissionHref } from './accessibility-columns'
import { FilterRow, SELECT_CLASS } from '@/components/admin/list/FilterRow'
import SectionPanel from '@/components/admin/list/SectionPanel'

const EXPORT_PATH = '/dashboard/admin/deployment/accessibility/submissions-export'
const PAGE_PARAMS = ['changed_page', 'no_changes_page'] as const

export default function SubmissionsTabClient(props: {
  /** A section with `loadFailed` shows "couldn't load", never its empty state. */
  sections: SectionPayload<SubmissionRow>[]; q: string; from: string; to: string
  /** Active column sort, parsed from `?sort=` by the server page. */
  sort: SortState
  searchCapped: boolean
  /** The viewer may open HR profiles: employee names link to them. */
  canViewEmployees: boolean
  /** `?detachment=` (a valid detachment id) and its name for the chip. */
  activeDetachment: string | null
  activeDetachmentName: string | null
  /** The detachment's name could not be read (the chip says "selected"). */
  detachmentNameFailed?: boolean
  /** The SA groups on offer in the picker, and the active `?sagroup=` (a known key only) with its label. */
  saGroupOptions: Array<{ key: string; label: string }>
  activeSaGroup: string | null
  activeSaGroupLabel: string | null
  /** The SA groups could not be read: the SA picker is gone for now. */
  saGroupsError?: boolean
  /** The chosen SA group has too many stores to filter: nothing was filtered. */
  saGroupOverCap: boolean
  /** `?check=` (a known value only): the supervisor address check filter. */
  activeCheck?: CheckFilter | null
}) {
  const {
    sections, q, from, to, sort, searchCapped, canViewEmployees, activeDetachment, activeDetachmentName, detachmentNameFailed = false,
    saGroupOptions, activeSaGroup, activeSaGroupLabel, saGroupsError = false, saGroupOverCap, activeCheck,
  } = props
  const router = useRouter()
  const { writeParams, hrefWith } = useUrlParams()
  const searchReset = useRef<(() => void) | null>(null)
  // Every filter or sort change restarts both sections at page 1 (page 3 of everyone is not page 3 of one detachment). Writes go through the
  // pending-aware writer: useSearchParams lags a pending navigation (lib/use-url-params.ts).
  const write = useCallback((edit: (sp: URLSearchParams) => void, push = true) => {
    writeParams((sp) => { edit(sp); for (const k of PAGE_PARAMS) sp.delete(k) }, push ? { push: true } : undefined)
  }, [writeParams])
  // The detachment and the SA group are one scope: picking either clears the other, since the detachment wins and a stale second chip would mislead.
  const setScope = useCallback((key: 'detachment' | 'sagroup', value: string | null) => {
    write((sp) => { sp.delete('detachment'); sp.delete('sagroup'); if (value) sp.set(key, value) })
  }, [write])
  const setParam = useCallback((key: string, value: string | null) => write((sp) => { if (value) sp.set(key, value); else sp.delete(key) }, false), [write])
  const setCheck = useCallback((value: string) => write((sp) => {
    const next = normalizeCheckFilter(value)
    if (next) sp.set('check', next); else sp.delete('check')
  }), [write])
  const onSort = useCallback((key: string) => {
    const dir = sort?.key !== key ? 'asc' : sort.dir === 'asc' ? 'desc' : null
    write((sp) => { if (dir) sp.set('sort', `${key}:${dir}`); else sp.delete('sort') })
  }, [sort, write])
  // The phone's Sort list picks a direction at once, through the same write and page reset as the header.
  const onSortPick = useCallback((next: SortState) => {
    write((sp) => { if (next) sp.set('sort', `${next.key}:${next.dir}`); else sp.delete('sort') })
  }, [write])
  // Chips clear just their own params and Clear all every filter, in ONE write (#2592); the sort stays.
  const clearParams = useCallback((keys: readonly string[]) => write((sp) => { for (const k of keys) sp.delete(k) }), [write])
  const SCOPE_KEYS = ['detachment', 'sagroup'] as const
  const ALL_FILTER_KEYS = ['q', 'from', 'to', 'check', ...SCOPE_KEYS] as const
  const chip = (key: string, label: string, keys: readonly string[]) => (
    { key, label, clearHref: hrefWith((sp) => { for (const k of keys) sp.delete(k); for (const p of PAGE_PARAMS) sp.delete(p) }), onClear: () => clearParams(keys) }
  )
  const activeFilters = [
    ...(q ? [chip('q', `Search: ${q}`, ['q'])] : []),
    ...(from || to ? [chip('dates', from && to ? `${from} to ${to}` : from ? `From ${from}` : `Until ${to}`, ['from', 'to'])] : []),
    ...(activeCheck ? [chip('check', `Check: ${CHECK_FILTER_LABELS[activeCheck]}`, ['check'])] : []),
    ...(activeDetachment || activeSaGroup
      ? [chip(
          activeDetachment ? 'detachment' : 'sagroup',
          activeDetachment ? `Detachment: ${activeDetachmentName ?? 'selected'}` : `SA group: ${activeSaGroupLabel ?? 'selected'}`,
          SCOPE_KEYS,
        )]
      : []),
  ]
  const columns = submissionColumnsFor({ canViewEmployees, sort, onSort })

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <FilterRow
          searchValue={q}
          searchPlaceholder="Search name or guard code…"
          onSearchCommit={(v) => setParam('q', v.trim() || null)}
          searchResetRef={searchReset}
          detachmentId={activeDetachment}
          onDetachmentCommit={(id) => setScope('detachment', id)}
        >
          {saGroupOptions.length > 0 && (
            <label className="flex w-full min-w-0 items-center gap-1 text-sm text-muted-foreground sm:w-auto">
              SA group
              <select value={activeSaGroup ?? ''} onChange={(e) => setScope('sagroup', e.target.value || null)} className={cn(TAP_SELECT_MD, SELECT_CLASS, 'min-w-0 flex-1 sm:flex-none')}>
                <option value="">All SA groups</option>
                {saGroupOptions.map((o) => <option key={o.key} value={o.key}>{o.label}</option>)}
              </select>
            </label>
          )}
          <label className="flex w-full min-w-0 items-center gap-1 text-sm text-muted-foreground sm:w-auto">
            Supervisor check
            <select value={activeCheck ?? ''} onChange={(e) => setCheck(e.target.value)} className={cn(TAP_SELECT_MD, SELECT_CLASS, 'min-w-0 flex-1 sm:flex-none')}>
              <option value="">All</option>
              {CHECK_FILTERS.map((c) => <option key={c} value={c}>{CHECK_FILTER_LABELS[c]}</option>)}
            </select>
          </label>
          <DateWindow from={from} to={to} onCommit={setParam} />
        </FilterRow>
        <ExportCsvButton exportPath={EXPORT_PATH} />
      </div>
      <div className="[&_select]:min-h-[44px]"><MobileSort options={SUBMISSION_SORT_OPTIONS} state={sort} setSort={onSortPick} /></div>
      {searchCapped && <Alert><AlertDescription>Showing submissions for the first 50 matching guards. Narrow your search to see the rest.</AlertDescription></Alert>}
      {(activeDetachment || activeSaGroup) && <p className="text-sm text-muted-foreground">Filters by the guard&apos;s current detachment.</p>}
      {saGroupOverCap && <Alert><AlertDescription>{SUBMISSION_OVER_CAP_NOTICE}</AlertDescription></Alert>}
      {saGroupsError && (
        <Alert><AlertDescription>Couldn&apos;t check the SA groups, so any SA group filter was dropped. These submissions cover every detachment the other filters allow.</AlertDescription></Alert>
      )}
      {detachmentNameFailed && <Alert><AlertDescription>Couldn&apos;t check: the name of the chosen detachment.</AlertDescription></Alert>}
      {activeFilters.length > 0 && (
        <ResultSummary
          sectionTotals={sections.map((s) => s.totalRows)}
          activeFilters={activeFilters}
          clearAllHref={hrefWith((sp) => { for (const k of ALL_FILTER_KEYS) sp.delete(k); for (const p of PAGE_PARAMS) sp.delete(p) })}
          onClearAll={() => clearParams(ALL_FILTER_KEYS)}
          onBeforeClear={(key) => { if (key === 'q' || key === 'all') searchReset.current?.() }}
          incomplete={sections.some((s) => s.loadFailed)}
          noun="submission"
        />
      )}
      {sections.map((s) => (
        <SectionPanel key={s.taxonomy.id} title={s.taxonomy.label} count={s.loadFailed ? undefined : s.totalRows}>
          {s.loadFailed ? (
            <LoadFailedAlert what="these submissions" />
          ) : (
            <>
              <ResponsiveTable
                columns={columns}
                rows={s.rows}
                rowKey={(r) => r.id}
                cardVariant="list"
                rowPadClass="py-3"
                tableMinWidth="900px"
                onRowClick={(r) => router.push(submissionHref(r))}
                emptyState={activeFilters.length > 0
                  ? <EmptyState kind="no-match" message="No submissions match these filters." onClearFilters={() => clearParams(ALL_FILTER_KEYS)} />
                  : <EmptyState kind="nothing-yet" message="No submissions here yet." />}
              />
              {/* The footer renders nothing for a single page: no bordered wrapper then, or it shows as an empty strip. */}
              {(s.totalRows > s.perPage || s.page > 1) && (
                <div className="mt-3 overflow-hidden rounded-lg border">
                  <PaginationFooter
                    page={s.page} perPage={s.perPage} total={s.totalRows} prevHref={s.prevHref} nextHref={s.nextHref}
                    // The page cuts a fixed SUBMISSIONS_PAGE_SIZE rows: the footer offers no other size.
                    perPageOptions={[SUBMISSIONS_PAGE_SIZE]} onPerPageChange={() => {}}
                  />
                </div>
              )}
            </>
          )}
        </SectionPanel>
      ))}
    </div>
  )
}

function DateWindow({ from, to, onCommit }: { from: string; to: string; onCommit: (key: 'from' | 'to', value: string | null) => void }) {
  // Only commit on a cleared or fully-formed YYYY-MM-DD (guards against partial-keystroke onChange firing in Safari/Firefox).
  const commit = (key: 'from' | 'to') => (e: React.ChangeEvent<HTMLInputElement>) => {
    const v = e.target.value
    if (v === '' || /^\d{4}-\d{2}-\d{2}$/.test(v)) onCommit(key, v || null)
  }
  return (
    <div className="flex w-full min-w-0 flex-wrap items-center gap-2 text-sm text-muted-foreground sm:w-auto">
      <label className="flex min-w-[10rem] flex-1 items-center gap-1 sm:flex-none">From <Input type="date" value={from} onChange={commit('from')} className={cn(TAP_MD, 'min-w-0 flex-1 sm:w-auto sm:flex-none')} /></label>
      <label className="flex min-w-[10rem] flex-1 items-center gap-1 sm:flex-none">To <Input type="date" value={to} onChange={commit('to')} className={cn(TAP_MD, 'min-w-0 flex-1 sm:w-auto sm:flex-none')} /></label>
    </div>
  )
}
