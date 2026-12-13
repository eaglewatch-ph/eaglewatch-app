'use client'

import { useCallback, useRef, useState } from 'react'
import Link from 'next/link'
import { usePathname } from 'next/navigation'
import { useUrlParams } from '@/lib/use-url-params'
import BulkSelectToggle from '@/components/admin/queue-page/BulkSelectToggle'
import QueuePageShell from '@/components/admin/queue-page/QueuePageShell'
import type { QueuePageConfig, BulkActionConfig, BulkAction } from '@/components/admin/queue-page/types'
import type { BulkSelection, BulkResult, BulkUndo } from '@/components/admin/queue-page/bulk-selection'
import type { ActiveFilter } from '@/components/admin/queue-page/result-summary'
import { ListExportMenu } from '@/components/dashboard/ListExportMenu'
import type { ColumnDef as CsvColumnDef } from '@/lib/dashboard/csv-export'
import { buildEmployeeTaxonomy, buildEmployeeColumns, employeeMobileFields, type EmployeeRow } from './employee-config'
import EmployeeSecondaryFilters from './EmployeeSecondaryFilters'
import { EMPLOYEE_TIERS } from '@/lib/employees/tiers'
import { serializeEmployeeFilter, buildEmployeeFilterSummary, type EmployeeListFilter, type EmployeeCohort } from '@/lib/employees/list-filter'
import { STATUS_LABELS } from '@/lib/employees'
import EmployeeExpandedPanel from './EmployeeExpandedPanel'
import type { ListSection } from './section-result'
import { LoadFailedAlert } from '@/components/ui/load-failed-alert'
import BulkMovementDialog from './BulkMovementDialog'
import { bulkApplyEmployeeMovement, bulkUndoEmployeeMovement, bulkUndoEmployeeMovementWithoutStore, recountEmployeeBulkFilter, type BulkApplyInput } from './bulk-actions'
import { exportEmployeeRows } from '../export-actions'
import type { ExportRow } from '../export-loader'
import { parseSort } from '@/lib/movements/sort-state'
import { cn } from '@/lib/utils'
import { useSafeRefresh } from '@/lib/ui/safe-refresh'
import { useBulkUndoRunner } from '@/components/admin/movements/useBulkUndoRunner'
import { employeeRegionLabels } from './search-region-labels'
import { TAP_MD } from '@/lib/ui/tap-target'

type SectionData = ListSection

type Props = {
  sections: SectionData[]
  perPage: number
  grouped: boolean
  canEdit: boolean
  /** Deployment edit: gates the row menu's File Movement / Change Status and the bulk Apply Movement (HR edit does not). */
  canFileMovement: boolean
  filter: EmployeeListFilter
  activeFilters: ActiveFilter[]
  tierCounts: { id: string; label: string; count: number }[]
  totalMatching: number
  grandTotal: number
  detachments: { id: string; name: string }[]
  statuses: string[]
  exportParams: Record<string, string | undefined>
  exportFilename: string
  exportColumns: CsvColumnDef<ExportRow>[]
  /** Null = the count read failed: the "Select all N matching" offer is hidden (picking rows on the page still works). */
  bulkEligibleMatching: number | null
  /** The status-counts read failed: tier chip counts and the "of N" total are hidden, not shown as 0. */
  countsFailed: boolean
  /** The detachment read failed: the picker would be empty, so the page says so. */
  detachmentsFailed: boolean
  sortRaw: string | null
  /** Which workforce is on screen. 'office' switches off the guard tier
   *  vocabulary wholesale — see the note on isOffice below. */
  cohort: EmployeeCohort
  /** Set when a search could not be ranked (too many matches or a failed read): the list is A–Z and this says why. */
  rankFallbackHint?: string | null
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
  const { writeParams, hrefWith } = useUrlParams()

  // Bulk-selection mode + the consumer-owned movement dialog. onBulk opens the
  // dialog and parks a resolver; the dialog's commit/cancel resolves the shell's
  // BulkActionBar promise (customConfirm contract).
  const [bulkMode, setBulkMode] = useState(false)
  const [dialogSel, setDialogSel] = useState<{ selection: BulkSelection; count: number } | null>(null)
  const resolverRef = useRef<((r: BulkResult) => void) | null>(null)

  const serializedFilter = serializeEmployeeFilter(props.filter)
  const detNames = props.detachments.reduce<Record<string, string>>((m, d) => { m[d.id] = d.name; return m }, {})
  const filterSummary = buildEmployeeFilterSummary(props.filter, detNames, STATUS_LABELS as Record<string, string>)

  const pageParamFor = (sectionId: string) => `${sectionId}_page`

  const pushParam = useCallback((key: string, value: string | null) => {
    writeParams((sp) => {
      if (value) sp.set(key, value)
      else sp.delete(key)
      if (key === 'q' || key === 'tier' || key === 'group') {
        for (const id of ['all', ...EMPLOYEE_TIERS.map((t) => t.id)]) sp.delete(`${id}_page`)
      }
    })
  }, [writeParams])

  // Swapping cohort drops every param whose vocabulary is cohort-specific: the
  // guard tier, a status that exists in only one cohort, and every section's
  // page number. Search, detachment and the sort survive — they mean the same
  // thing on both sides.
  const switchCohort = useCallback((next: 'office' | null) => {
    writeParams((sp) => {
      if (next) sp.set('cohort', next)
      else sp.delete('cohort')
      sp.delete('tier')
      sp.delete('status')
      sp.delete('group')
      sp.delete('band')
      sp.delete('workforce')
      sp.delete('rehiredAwol')
      sp.delete('medicalExpired')
      sp.delete('reapplied')
      for (const id of ['all', ...EMPLOYEE_TIERS.map((t) => t.id)]) sp.delete(`${id}_page`)
    })
  }, [writeParams])

  const hrefForPage = useCallback((sectionId: string, page: number) => hrefWith((sp) => {
    const k = pageParamFor(sectionId)
    if (page <= 1) sp.delete(k)
    else sp.set(k, String(page))
  }), [hrefWith])

  // Server-side sort (?sort=key:dir). Goes through the same useUrlParams writer
  // as every other control here (and as EmployeeSecondaryFilters), so a sort
  // change lands on top of a filter change that is still in flight instead of
  // overwriting it. A sort change resets every section's page param so the user
  // lands on page 1 of the newly-ordered list.
  const sort = parseSort(props.sortRaw)
  const onSortCommit = useCallback((key: string | null, dir: 'asc' | 'desc' | null) => {
    writeParams((sp) => {
      if (!key || !dir) sp.delete('sort')
      else sp.set('sort', `${key}:${dir}`)
      for (const id of ['all', ...EMPLOYEE_TIERS.map((t) => t.id)]) sp.delete(`${id}_page`)
    })
  }, [writeParams])

  const taxonomy = buildEmployeeTaxonomy(props.grouped)

  const sectionsForShell = props.sections.map((s) => {
    const tax = taxonomy.find((t) => t.id === s.sectionId)!
    return {
      taxonomy: tax,
      rows: s.rows,
      totalRows: s.totalRows,
      loadFailed: s.loadFailed,
      page: s.page,
      perPage: props.perPage,
      prevHref: s.page > 1 ? hrefForPage(s.sectionId, s.page - 1) : null,
      nextHref: s.page * props.perPage < s.totalRows ? hrefForPage(s.sectionId, s.page + 1) : null,
    }
  })

  // The office cohort's status ('office_staff') belongs to no guard tier, so
  // every tier-shaped affordance would render empty and wrong: the 4 tier chips
  // would all read 0, "Group by tier" would produce 4 empty sections, and bulk
  // movements are guard operations that mean nothing for a head-office record.
  // Switch the whole vocabulary off rather than show it broken.
  const isOffice = props.cohort === 'office'
  const typePills = (props.grouped || isOffice)
    ? undefined
    : props.tierCounts.map((t) => ({ id: t.id, label: t.label, count: props.countsFailed ? undefined : t.count }))

  // One "Apply Movement" bulk action. customConfirm → the shell calls onBulk
  // directly (both modes); onBulk opens our dialog and resolves the shell's
  // promise on commit (the BulkResult) or cancel ({ok,applied:0}).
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

  // Bulk movement is a Deployment write (bulkApplyEmployeeMovement -> requireSectionEdit('deployment')), so
  // Apply Movement, select-all-matching and the undo toast all follow canFileMovement, not HR edit (#1977).
  const bulkActions: BulkActionConfig | undefined = (props.canFileMovement && !isOffice) ? {
    enabled: true,
    actions: [applyAction],
    // No offer when the eligible count failed to load: "Select all 0 matching" would be false.
    selectAllMatching: props.bulkEligibleMatching === null ? undefined : {
      totalMatching: props.bulkEligibleMatching,
      filter: serializedFilter,
      filterSummary,
      noun: 'guard',
      recount: (f) => recountEmployeeBulkFilter(f),
    },
    onUndo: async (undo: BulkUndo) => { await runUndo(undo.token) },
  } : undefined

  const config: QueuePageConfig<EmployeeRow> = {
    title: isOffice ? 'Office staff' : 'Employees',
    subtitle: isOffice
      ? 'Head-office records. Not part of the guard workforce, and excluded from every guard headcount.'
      : 'All employees across every tier.',
    // Per-cohort so a saved view or column layout built for one workforce is
    // never restored onto the other — their status vocabularies are disjoint.
    storageKey: isOffice ? 'employees-list-office' : 'employees-list',
    columnControls: true,
    savedViews: true,
    mobileViewToggle: true,
    tableMinWidth: '980px',
    statusTaxonomy: taxonomy,
    allowedTransitions: {},
    transitionsRequiringReason: new Set<string>(),
    transitionsWithOptionalReason: new Set<string>(),
    columns: buildEmployeeColumns({ canEdit: props.canEdit, canFileMovement: props.canFileMovement }),
    mobileFields: employeeMobileFields,
    filterConfig: {
      typePills,
      controlsOnTop: true,
      search: { placeholder: 'Search name or guard code…', defaultValue: props.filter.q ?? '' },
      extraSlots: (
        <EmployeeSecondaryFilters detachments={props.detachments} statuses={props.statuses} />
      ),
    },
    resultSummary: {
      sectionTotals: props.sections.map((s) => s.totalRows),
      activeFilters: props.activeFilters,
      clearAllHref: pathname,
      noun: 'employee',
      grandTotal: props.countsFailed ? undefined : props.grandTotal,
      incomplete: props.sections.some((s) => s.loadFailed) || undefined,
    },
    bulkActions,
    // Ranked-search regions: "Exact code match" label, terminal divider and
    // muted Permanently Inactive rows. Rows carry their own markers (set only
    // on the ungrouped ranked view), so every other view renders unchanged.
    rowRegions: {
      leadIn: (row, view, colSpan) => {
        const labels = employeeRegionLabels(row)
        if (labels.length === 0) return null
        if (view === 'table') {
          return labels.map((l) => (
            <tr key={`${row.id}-${l.kind}`} data-search-region={l.kind}>
              <td colSpan={colSpan} className="bg-gray-50 px-3 py-1.5 text-xs font-semibold uppercase tracking-wide text-gray-500">
                {l.text}
              </td>
            </tr>
          ))
        }
        return labels.map((l) => (
          <div key={`${row.id}-${l.kind}`} data-search-region={l.kind} className="col-span-full px-1 pt-1 text-xs font-semibold uppercase tracking-wide text-gray-500">
            {l.text}
          </div>
        ))
      },
      muted: (row) => row.searchMuted === true,
    },
    keyboardShortcuts: true,
    expandedContent: (row: EmployeeRow) => (
      <EmployeeExpandedPanel id={row.id} guardCode={row.guard_code} />
    ),
    onTransition: async () => ({ ok: true as const }),
    headerAction: (
      <div className="flex flex-wrap items-center gap-2">
        {/* Cohort lens — which workforce the page is looking at. A total
            partition (EMPLOYEE_COHORTS), so these two tabs between them show
            every employee row exactly once. Switching cohort clears the
            tier/status/page params, whose vocabularies don't carry across. */}
        <span className="inline-flex overflow-hidden rounded-md border border-gray-300 text-sm" role="group" aria-label="Workforce">
          <button
            type="button"
            onClick={() => { if (isOffice) switchCohort(null) }}
            aria-pressed={!isOffice}
            className={cn(TAP_MD, `px-3 py-1.5 ${!isOffice ? 'bg-gray-900 text-white' : 'bg-white text-gray-700 hover:bg-gray-50'}`)}
          >
            Field workforce
          </button>
          <button
            type="button"
            onClick={() => { if (!isOffice) switchCohort('office') }}
            aria-pressed={isOffice}
            className={cn(TAP_MD, `border-l border-gray-300 px-3 py-1.5 ${isOffice ? 'bg-gray-900 text-white' : 'bg-white text-gray-700 hover:bg-gray-50'}`)}
          >
            Office staff
          </button>
        </span>
        {/* View mode — flat list vs. server-grouped by tier (URL-driven ?group) */}
        {!isOffice && (
        <span className="inline-flex overflow-hidden rounded-md border border-gray-300 text-sm" role="group" aria-label="List grouping">
          <button
            type="button"
            onClick={() => { if (props.grouped) pushParam('group', null) }}
            aria-pressed={!props.grouped}
            className={cn(TAP_MD, `px-3 py-1.5 ${!props.grouped ? 'bg-gray-900 text-white' : 'bg-white text-gray-700 hover:bg-gray-50'}`)}
          >
            Flat list
          </button>
          <button
            type="button"
            onClick={() => { if (!props.grouped) pushParam('group', 'tier') }}
            aria-pressed={props.grouped}
            className={cn(TAP_MD, `border-l border-gray-300 px-3 py-1.5 ${props.grouped ? 'bg-gray-900 text-white' : 'bg-white text-gray-700 hover:bg-gray-50'}`)}
          >
            Group by tier
          </button>
        </span>
        )}
        {/* The only control that turns bulkMode on, so it follows the bulk actions' flag (Deployment edit). */}
        {props.canFileMovement && !isOffice && (
          <BulkSelectToggle
            bulkMode={bulkMode}
            onBulkModeChange={setBulkMode}
          />
        )}
        <ListExportMenu label={isOffice ? 'Office staff' : 'Employees'} csv={{ filename: props.exportFilename, columns: props.exportColumns, fetchRows: () => exportEmployeeRows(props.exportParams) }} />
        {props.canEdit && (
          <Link href="/dashboard/admin/human-resources/employees/new"
            className={cn(TAP_MD, 'px-3 py-1.5 bg-blue-600 text-white text-sm font-medium rounded-lg hover:bg-blue-700 whitespace-nowrap inline-flex items-center')}>
            + Add Employee
          </Link>
        )}
        <Link href="/dashboard/admin/human-resources/employees"
          className={cn(TAP_MD, 'text-sm text-gray-600 hover:text-gray-900 inline-flex items-center')}>
          ← Dashboard
        </Link>
      </div>
    ),
  }

  return (
    <>
      {props.countsFailed && <LoadFailedAlert what="the employee counts" />}
      {props.detachmentsFailed && <LoadFailedAlert what="the detachment list" />}
      {props.rankFallbackHint && (
        <p role="status" className="text-sm text-gray-600">{props.rankFallbackHint}</p>
      )}
      <QueuePageShell
        config={config}
        sections={sectionsForShell}
        getRowId={(r) => r.id}
        getRowKind={(r) => r.status}
        clearFiltersHref={pathname}
        searchValue={props.filter.q ?? ''}
        activePillId={isOffice ? null : props.filter.tier ?? null}
        detachmentId={null}
        onSearchCommit={(v) => pushParam('q', v || null)}
        onPillCommit={(id) => pushParam('tier', id)}
        onDetachmentCommit={() => {}}
        onPerPageCommit={(n) => pushParam('pageSize', String(n))}
        sort={sort}
        onSortCommit={onSortCommit}
        bulkMode={bulkMode}
      />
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
    </>
  )
}
