'use client'

// The Employees list: workforce and grouping switches, the tier chips, the filters, then one Panel per tier section (one "Employees" panel when
// the list is flat), each a ResponsiveTable (phone cards + a table with the row's actions pinned right) and its server pager. Same pattern as the
// Guard Requests list: every column shows, there is no column picker, saved view or Cards / Table switch, and there are no swipe or keyboard shortcuts.
// The page heading (with Add Employee and Export) and the load-failed alerts belong to page.tsx. This file owns the bulk Apply Movement dialog and its undo.

import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { usePathname, useSearchParams } from 'next/navigation'
import { useUrlParams } from '@/lib/use-url-params'
import { useIsMobile } from '@/lib/use-is-mobile'
import BulkSelectToggle from '@/components/admin/queue-page/BulkSelectToggle'
import { BulkSelectionProvider } from '@/components/admin/queue-page/BulkSelectionContext'
import PaginationFooter from '@/components/admin/queue-page/PaginationFooter'
import ResultSummary from '@/components/admin/queue-page/ResultSummary'
import type { BulkAction } from '@/components/admin/queue-page/types'
import type { BulkSelection, BulkResult, BulkUndo } from '@/components/admin/queue-page/bulk-selection'
import type { ActiveFilter } from '@/components/admin/queue-page/result-summary'
import ResponsiveTable from '@/components/cards/responsive-table'
import MobileSort from '@/components/tables/MobileSortSelect'
import { BackToTop } from '@/components/ui/BackToTop'
import { Button } from '@/components/ui/button'
import { EmptyState } from '@/components/ui/empty-state'
import { BulkBar } from '@/components/admin/list/bulk'
import { FilterRow } from '@/components/admin/list/FilterRow'
import SectionPanel from '@/components/admin/list/SectionPanel'
import { parseSort, type SortState } from '@/lib/queue-page/sort'
import { employeeColumnsFor, employeeSections, employeeTicks, detailsId, EMPLOYEE_SORT_OPTIONS } from './employee-config'
import EmployeeSecondaryFilters from './EmployeeSecondaryFilters'
import EmployeeExpandedPanel from './EmployeeExpandedPanel'
import type { ListSection } from './section-result'
import BulkMovementDialog from './BulkMovementDialog'
import { bulkApplyEmployeeMovement, bulkUndoEmployeeMovement, bulkUndoEmployeeMovementWithoutStore, recountEmployeeBulkFilter, type BulkApplyInput } from './bulk-actions'
import { EMPLOYEE_TIERS } from '@/lib/employees/tiers'
import { serializeEmployeeFilter, buildEmployeeFilterSummary, type EmployeeListFilter, type EmployeeCohort } from '@/lib/employees/list-filter'
import { STATUS_LABELS } from '@/lib/employees'
import { useSafeRefresh } from '@/lib/ui/safe-refresh'
import { useBulkUndoRunner } from '@/components/admin/movements/useBulkUndoRunner'
import { TAP_MD } from '@/lib/ui/tap-target'

const PAGE_PARAMS = ['all', ...EMPLOYEE_TIERS.map((t) => t.id)].map((id) => `${id}_page`)
const FILTER_KEYS = ['q', 'tier', 'det', 'status', 'code', 'reapplied', 'rehiredAwol', 'medicalExpired', 'band', 'workforce'] as const
// Switching workforce drops every param whose vocabulary is cohort-specific; search, detachment and sort mean the same on both sides.
const COHORT_KEYS = ['tier', 'status', 'group', 'band', 'workforce', 'rehiredAwol', 'medicalExpired', 'reapplied'] as const
const PER_PAGE_OPTIONS = [10, 20, 25, 50, 100]

type Props = {
  sections: ListSection[]
  perPage: number
  grouped: boolean
  canEdit: boolean
  /** Deployment edit: gates the row menu's File Movement and the bulk Apply Movement (HR edit does not). */
  canFileMovement: boolean
  filter: EmployeeListFilter
  activeFilters: ActiveFilter[]
  tierCounts: { id: string; label: string; count: number }[]
  grandTotal: number
  detachments: { id: string; name: string }[]
  statuses: string[]
  /** Null = the count read failed: the "Select all N matching" offer is hidden (picking rows on the page still works). */
  bulkEligibleMatching: number | null
  /** The status-counts read failed: tier chip counts and the "of N" total are hidden, not shown as 0 (page.tsx shows the alert). */
  countsFailed: boolean
  sortRaw: string | null
  /** Which workforce is on screen. 'office' switches off the guard tier vocabulary wholesale (see isOffice below). */
  cohort: EmployeeCohort
  /** Set when a search could not be ranked (too many matches or a failed read): the list is A–Z and this says why. */
  rankFallbackHint?: string | null
}

/** One button of a switch group: the chosen one is pressed (and shaded). */
function Choice({ on, onClick, children }: { on: boolean; onClick: () => void; children: ReactNode }) {
  return (
    <Button type="button" variant={on ? 'default' : 'outline'} aria-pressed={on} onClick={onClick} className={TAP_MD}>{children}</Button>
  )
}

export default function EmployeesListClient(props: Props) {
  const safeRefresh = useSafeRefresh()
  // The result dialog's Undo runs through one runner: fixed failure texts + one safe refresh, and a closed-store refusal offers "Undo without a store".
  const { runUndo, dialog: undoDialog } = useBulkUndoRunner({
    breadcrumbKey: 'employees-bulk:undo',
    undo: bulkUndoEmployeeMovement,
    undoWithoutStore: bulkUndoEmployeeMovementWithoutStore,
    rejectedText: 'Undo failed — check your connection and try again. The change may already be undone.',
    refresh: () => { void safeRefresh() },
    safeRefresh,
  })
  const pathname = usePathname()
  const deepLinkRow = useSearchParams()?.get('row') ?? null
  const { writeParams, hrefWith } = useUrlParams()
  const searchReset = useRef<(() => void) | null>(null)
  const sort: SortState = parseSort(props.sortRaw)

  // Bulk-selection mode + the movement dialog. The bar's Apply Movement opens the dialog and parks a resolver; the dialog's commit / cancel
  // resolves the bar's promise (customConfirm contract).
  const [bulkMode, setBulkMode] = useState(false)
  const [dialogSel, setDialogSel] = useState<{ selection: BulkSelection; count: number } | null>(null)
  const resolverRef = useRef<((r: BulkResult) => void) | null>(null)
  // A shared link (?row=<id>) opens that row's panel. Nothing server-side reads `row`, so a toggle writes it shallow (no navigation, no refetch).
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(() => new Set(deepLinkRow ? [deepLinkRow] : []))
  const onToggle = useCallback((id: string) => {
    const opening = !expanded.has(id)
    setExpanded((prev) => { const next = new Set(prev); if (!next.delete(id)) next.add(id); return next })
    writeParams((sp) => { if (opening) sp.set('row', id); else if (sp.get('row') === id) sp.delete('row') }, { shallow: true })
  }, [expanded, writeParams])

  const serializedFilter = serializeEmployeeFilter(props.filter)
  const detNames = props.detachments.reduce<Record<string, string>>((m, d) => { m[d.id] = d.name; return m }, {})
  const filterSummary = buildEmployeeFilterSummary(props.filter, detNames, STATUS_LABELS as Record<string, string>)

  // Every filter, sort or workforce change restarts every section at page 1.
  const write = useCallback((edit: (sp: URLSearchParams) => void) => {
    writeParams((sp) => { edit(sp); for (const k of PAGE_PARAMS) sp.delete(k) })
  }, [writeParams])
  const pushParam = useCallback((key: string, value: string | null) => write((sp) => { if (value) sp.set(key, value); else sp.delete(key) }), [write])
  const switchCohort = useCallback((next: 'office' | null) => write((sp) => {
    if (next) sp.set('cohort', next); else sp.delete('cohort')
    for (const k of COHORT_KEYS) sp.delete(k)
  }), [write])
  const clearFilters = useCallback(() => { searchReset.current?.(); write((sp) => { for (const k of FILTER_KEYS) sp.delete(k) }) }, [write])
  const onSortPick = useCallback((next: SortState) => write((sp) => { if (next) sp.set('sort', `${next.key}:${next.dir}`); else sp.delete('sort') }), [write])
  const onSort = useCallback((key: string) => {
    const dir = sort?.key !== key ? 'asc' : sort.dir === 'asc' ? 'desc' : null
    onSortPick(dir ? { key, dir } : null)
  }, [sort, onSortPick])
  const hrefFor = (sectionId: string, page: number) => hrefWith((sp) => { if (page <= 1) sp.delete(`${sectionId}_page`); else sp.set(`${sectionId}_page`, String(page)) })

  // The office cohort's status ('office_staff') belongs to no guard tier, so every tier-shaped affordance would render empty and wrong: the 4 tier
  // chips would all read 0, "Group by tier" would produce 4 empty sections, and bulk movements are guard operations that mean nothing for a
  // head-office record. Switch the whole vocabulary off rather than show it broken.
  const isOffice = props.cohort === 'office'
  const canBulk = props.canFileMovement && !isOffice
  const titles = employeeSections(props.grouped)

  // One "Apply Movement" bulk action (a Deployment write: bulkApplyEmployeeMovement -> requireSectionEdit('deployment'), so it follows
  // canFileMovement, not HR edit, #1977). Opens our dialog and resolves the bar's promise on commit (the BulkResult) or cancel.
  const applyAction: BulkAction = {
    label: 'Apply Movement',
    tone: 'primary',
    customConfirm: true,
    onBulk: (selection: BulkSelection): Promise<BulkResult> => {
      const count = selection.mode === 'ids'
        ? selection.ids.length
        : Math.max(0, (props.bulkEligibleMatching ?? 0) - selection.excludedIds.length)
      setDialogSel({ selection, count })
      return new Promise<BulkResult>((resolve) => { resolverRef.current = resolve })
    },
  }
  // No offer when the eligible count failed to load: "Select all 0 matching" would be false.
  const selectAllMatching = props.bulkEligibleMatching === null ? undefined : {
    totalMatching: props.bulkEligibleMatching,
    filter: serializedFilter,
    filterSummary,
    noun: 'guard',
    recount: (f: Parameters<typeof recountEmployeeBulkFilter>[0]) => recountEmployeeBulkFilter(f),
  }

  // ResponsiveTable renders the phone cards and the desktop table and hides one with CSS, so an open row's panel mounts in the visible layout
  // only (one fetch, one id). `useIsMobile` starts false before mount: wait one effect so a phone with a shared ?row= link never mounts the desktop copy first.
  // Its px query can disagree with the CSS `md` (48rem) breakpoint (a larger browser font), so once known the same signal also picks ResponsiveTable's `view`.
  const isPhone = useIsMobile()
  const [layoutKnown, setLayoutKnown] = useState(false)
  useEffect(() => setLayoutKnown(true), [])
  const panel = useCallback((r: { id: string; guard_code: string | null }) => <EmployeeExpandedPanel id={r.id} guardCode={r.guard_code} />, [])
  const phonePanel = useCallback((r: { id: string; guard_code: string | null }) => (layoutKnown && isPhone ? panel(r) : null), [layoutKnown, isPhone, panel])
  const columns = useMemo(
    () => employeeColumnsFor({ canEdit: props.canEdit, canFileMovement: props.canFileMovement, sort, onSort, bulk: bulkMode && canBulk, grouped: props.grouped, expanded, onToggle, panel: phonePanel }),
    [props.canEdit, props.canFileMovement, sort, onSort, bulkMode, canBulk, props.grouped, expanded, onToggle, phonePanel],
  )
  const filtersActive = props.activeFilters.length > 0

  return (
    <BulkSelectionProvider bulkMode={bulkMode && canBulk}>
      <div className="space-y-4">
        <div className="flex flex-wrap items-center gap-2">
          {/* Workforce lens: a total partition (EMPLOYEE_COHORTS), so the two buttons between them show every employee row exactly once. */}
          <span className="flex flex-wrap items-center gap-2" role="group" aria-label="Workforce">
            <Choice on={!isOffice} onClick={() => { if (isOffice) switchCohort(null) }}>Field workforce</Choice>
            <Choice on={isOffice} onClick={() => { if (!isOffice) switchCohort('office') }}>Office staff</Choice>
          </span>
          {!isOffice && (
            <span className="flex flex-wrap items-center gap-2" role="group" aria-label="List grouping">
              <Choice on={!props.grouped} onClick={() => { if (props.grouped) pushParam('group', null) }}>Flat list</Choice>
              <Choice on={props.grouped} onClick={() => { if (!props.grouped) pushParam('group', 'tier') }}>Group by tier</Choice>
            </span>
          )}
          {/* The only control that turns bulkMode on, so it follows the bulk actions' flag (Deployment edit). */}
          {canBulk && <BulkSelectToggle bulkMode={bulkMode} onBulkModeChange={setBulkMode} variant="outline" />}
        </div>
        {!props.grouped && !isOffice && (
          <div className="flex flex-wrap items-center gap-2" role="group" aria-label="Tier">
            <Choice on={!props.filter.tier} onClick={() => pushParam('tier', null)}>All</Choice>
            {props.tierCounts.map((t) => (
              <Choice key={t.id} on={props.filter.tier === t.id} onClick={() => pushParam('tier', t.id)}>
                {t.label}{!props.countsFailed && <> ({t.count.toLocaleString('en-PH')})</>}
              </Choice>
            ))}
          </div>
        )}
        <FilterRow
          searchValue={props.filter.q ?? ''}
          searchPlaceholder="Search name or guard code…"
          // The raw value goes to the URL (blank = none): useUrlDraft records the raw draft as committed, so a trimmed echo would read as an external change and overwrite what is still being typed.
          onSearchCommit={(v) => pushParam('q', v.trim() ? v : null)}
          searchResetRef={searchReset}
        >
          <EmployeeSecondaryFilters detachments={props.detachments} statuses={props.statuses} />
        </FilterRow>
        <p className="text-sm text-muted-foreground">Search matches a name or a guard code, including earlier codes. Words you type must all match.</p>
        {props.rankFallbackHint && <p role="status" className="text-sm text-muted-foreground">{props.rankFallbackHint}</p>}
        <div className="[&_select]:min-h-[44px]"><MobileSort options={EMPLOYEE_SORT_OPTIONS} state={sort} setSort={onSortPick} /></div>
        <ResultSummary
          sectionTotals={props.sections.map((s) => s.totalRows)}
          activeFilters={props.activeFilters}
          clearAllHref={pathname}
          onClearAll={clearFilters}
          onBeforeClear={(key) => { if (key === 'q' || key === 'all') searchReset.current?.() }}
          noun="employee"
          grandTotal={props.countsFailed ? undefined : props.grandTotal}
          incomplete={props.sections.some((s) => s.loadFailed) || undefined}
        />
        {props.sections.map((s) => {
          const title = titles.find((t) => t.id === s.sectionId)?.label ?? 'Employees'
          return (
            <SectionPanel
              key={s.sectionId}
              title={title}
              count={s.loadFailed ? undefined : s.totalRows}
              tickRows={canBulk && !s.loadFailed ? s.rows.filter((r) => employeeTicks(r, props.grouped)).map((r) => ({ id: r.id, kind: r.status })) : undefined}
            >
              {s.loadFailed ? (
                <p className="text-sm text-muted-foreground">This list could not be loaded. See the message above, then reload.</p>
              ) : (
                <>
                  <ResponsiveTable
                    columns={columns}
                    rows={s.rows}
                    rowKey={(r) => r.id}
                    view={layoutKnown ? (isPhone ? 'cards' : 'table') : undefined}
                    cardVariant="list"
                    cardDetails={{ open: (r) => expanded.has(r.id), onToggle: (r) => onToggle(r.id) }}
                    rowPadClass="py-3"
                    tableMinWidth="1300px"
                    // The ranked search mutes a Permanently Inactive match; its region labels ("Exact code match", the terminal divider) sit in the name cell.
                    rowClassName={(r) => (r.searchMuted ? 'opacity-60' : '')}
                    expandedRow={(r) => (expanded.has(r.id) && layoutKnown && !isPhone ? <div id={detailsId(r.id)}>{panel(r)}</div> : null)}
                    emptyState={filtersActive
                      ? <EmptyState kind="no-match" message="No employees match these filters." onClearFilters={clearFilters} />
                      : <EmptyState kind="nothing-yet" message="No employees here." />}
                  />
                  {(s.totalRows > props.perPage || s.page > 1) && (
                    <div className="mt-3 overflow-hidden rounded-lg border">
                      <PaginationFooter
                        page={s.page} perPage={props.perPage} total={s.totalRows}
                        prevHref={s.page > 1 ? hrefFor(s.sectionId, s.page - 1) : null}
                        nextHref={s.page * props.perPage < s.totalRows ? hrefFor(s.sectionId, s.page + 1) : null}
                        perPageOptions={PER_PAGE_OPTIONS} onPerPageChange={(n) => pushParam('pageSize', String(n))}
                      />
                    </div>
                  )}
                </>
              )}
            </SectionPanel>
          )
        })}
      </div>
      {canBulk && (
        <BulkBar
          actions={[applyAction]}
          selectAllMatching={selectAllMatching}
          onUndo={async (undo: BulkUndo) => { await runUndo(undo.token) }}
        />
      )}
      {undoDialog}
      {dialogSel && (
        <BulkMovementDialog
          open
          selection={dialogSel.selection}
          capturedCount={dialogSel.count}
          filterSummary={filterSummary}
          filter={serializedFilter}
          recount={(f) => recountEmployeeBulkFilter(f)}
          detachments={props.detachments}
          onApply={(input: BulkApplyInput) => bulkApplyEmployeeMovement(input)}
          onRefused={() => { void safeRefresh() }}
          onResult={(r) => { resolverRef.current?.(r); resolverRef.current = null; setDialogSel(null); if (r.ok) void safeRefresh() }}
          onCancel={() => { resolverRef.current?.({ ok: true, cancelled: true }); resolverRef.current = null; setDialogSel(null) }}
        />
      )}
      <BackToTop />
    </BulkSelectionProvider>
  )
}
