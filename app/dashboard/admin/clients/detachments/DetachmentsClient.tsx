'use client'

import { useCallback, useEffect, useRef, useState } from 'react'
import Link from 'next/link'
import { Wrench, ChevronDown } from 'lucide-react'
import {
  DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { usePathname } from 'next/navigation'
import { useUrlParams } from '@/lib/use-url-params'
import BulkSelectToggle from '@/components/admin/queue-page/BulkSelectToggle'
import QueuePageShell from '@/components/admin/queue-page/QueuePageShell'
import type { QueuePageConfig, BulkActionConfig, BulkAction } from '@/components/admin/queue-page/types'
import type { BulkSelection, BulkResult, BulkUndo } from '@/components/admin/queue-page/bulk-selection'
import type { ActiveFilter } from '@/components/admin/queue-page/result-summary'
import { ListExportMenu } from '@/components/dashboard/ListExportMenu'
import type { ColumnDef as CsvColumnDef } from '@/lib/dashboard/csv-export'
import { DETACHMENT_TAXONOMY, buildDetachmentColumns, buildDetachmentMobileFields, type DetachmentRow } from './detachment-config'
import DetachmentExpandedPanel from './DetachmentExpandedPanel'
import DetachmentSecondaryFilters from './DetachmentSecondaryFilters'
import { bulkUpdateDetachmentStatus, bulkSetDetachmentMinYears, countDatedTerminated, recountDetachmentFilter, recountDetachmentSelection } from './bulk-actions'
import { runBulkUndo } from './bulk-undo'
import { decideStatusBulk } from './status-bulk-decision'
import MinYearsBulkDialog from './MinYearsBulkDialog'
import StatusBulkDialog from './StatusBulkDialog'
import { useToday } from '@/lib/datetime/today-context'
import { noteServerReached, useSafeRefresh } from '@/lib/ui/safe-refresh'
import { addBreadcrumbLazy } from '@/lib/monitoring/sentry-lazy'
import { isNextRedirect } from '@/lib/offline/queue-handlers'
import { isSignedOutRejection } from '@/lib/auth/signed-out'
import { buildFilterSummary, serializeDetachmentFilter, type DetachmentFilter } from '@/lib/detachments/filter'
import { parseSort } from '@/lib/queue-page/sort'
import type { ExportRow } from './export-loader'
import { exportDetachmentRows } from './export-actions'
import type { DetachmentStatus } from '@/types/master-lists'
import { MapViewDynamic } from './map/MapView.dynamic'
import { clearPinCache } from './map/pin-cache'
import type { LensKey } from './map/lens-registry'
import type { TroubleAccess } from '@/lib/trouble/types'
import { cn } from '@/lib/utils'
import { DATA_COMPLETENESS_HREF } from '@/lib/detachments/data-completeness-href'
import { TAP_MD } from '@/lib/ui/tap-target'

type SectionData = {
  statusId: string
  rows: DetachmentRow[]
  totalRows: number
  page: number
}

type Props = {
  sections: SectionData[]
  perPage: number
  canEdit: boolean
  canRoster?: boolean
  /** Deployment EDIT: gates the drawer's "File movement" and unlocks the request modal's kind toggle. */
  canFileMovement?: boolean
  canMerge?: boolean
  filter: DetachmentFilter
  clientNames: Record<string, string>
  groupNames: Record<string, string>
  activeFilters: ActiveFilter[]
  totalMatching: number
  grandTotal: number
  areas: string[]
  cities: string[]
  clients: { id: string; name: string; logo_url?: string | null }[]
  areaCounts: Record<string, number>
  cityCounts: Record<string, number>
  companyCounts: Record<string, number>
  groups: { id: string; name: string }[]
  /** false while zero Client Groups exist: the Group filter and column are hidden. */
  hasClientGroups: boolean
  groupCounts: Record<string, number>
  pinnedCount: number
  showMySites: boolean
  exportParams: Record<string, string | undefined>
  exportFilename: string
  exportColumns: CsvColumnDef<ExportRow>[]
  sortRaw: string | null
  accessibleLenses: { key: LensKey; label: string }[]
  heatSections: string[]
  troubleAccess?: TroubleAccess
}

const STATUS_PAGE_PARAM: Record<string, string> = {
  operational: 'operational_page',
  single_post: 'single_post_page',
  terminated:  'terminated_page',
}

export default function DetachmentsClient(props: Props) {
  const safeRefresh = useSafeRefresh()
  const pathname = usePathname()
  const { writeParams, hrefWith } = useUrlParams()
  const [bulkMode, setBulkMode] = useState(false)

  // Bulk min-years dialog ("Set min. exp." customConfirm action, mirroring
  // EmployeesListClient's BulkMovementDialog wiring): onBulk opens the dialog
  // and parks a resolver; the dialog's commit/cancel resolves the shell's
  // BulkActionBar promise.
  const [minYearsDialogSel, setMinYearsDialogSel] = useState<{ selection: BulkSelection; count: number } | null>(null)
  const minYearsResolverRef = useRef<((r: BulkResult) => void) | null>(null)

  // Bulk status dialog (→ Terminated asks for the termination date; → Operational / → Single Post ask
  // mistake-vs-reopened when the selection holds dated terminated stores). Same parked-resolver wiring.
  const today = useToday()
  const [statusDialog, setStatusDialog] = useState<{ target: DetachmentStatus; selection: BulkSelection; count: number; datedCount: number } | null>(null)
  const statusResolverRef = useRef<((r: BulkResult) => void) | null>(null)

  // All three writers go through useUrlParams so they build on each other's
  // pending changes instead of on the lagging useSearchParams — and so they
  // build on DetachmentSecondaryFilters' pending changes too, which is the
  // pairing that actually dropped a search in testing.
  const pushParam = useCallback((key: string, value: string | null) => {
    writeParams((sp) => {
      if (value) sp.set(key, value)
      else sp.delete(key)
      if (key === 'q') {
        for (const k of Object.values(STATUS_PAGE_PARAM)) sp.delete(k)
      }
    })
  }, [writeParams])

  // Column sort. Persisted as `?sort=key:dir`; the server page applies the
  // ordering across the full filtered set before paginating (so it sorts every
  // row, not just the visible page). Changing sort resets to page 1.
  const sort = parseSort(props.sortRaw)
  const onSortCommit = useCallback((key: string | null, dir: 'asc' | 'desc' | null) => {
    writeParams((sp) => {
      if (!key || !dir) sp.delete('sort')
      else sp.set('sort', `${key}:${dir}`)
      for (const k of Object.values(STATUS_PAGE_PARAM)) sp.delete(k)
    })
  }, [writeParams])

  const hrefForPage = useCallback((pageParam: string, page: number) => hrefWith((sp) => {
    if (page <= 1) sp.delete(pageParam)
    else sp.set(pageParam, String(page))
  }), [hrefWith])

  const sectionsForShell = props.sections.map((s) => {
    const taxonomy = DETACHMENT_TAXONOMY.find((t) => t.id === s.statusId)!
    const pageParam = STATUS_PAGE_PARAM[s.statusId]
    return {
      taxonomy,
      rows: s.rows,
      totalRows: s.totalRows,
      page: s.page,
      perPage: props.perPage,
      prevHref: s.page > 1 ? hrefForPage(pageParam, s.page - 1) : null,
      nextHref: s.page * props.perPage < s.totalRows ? hrefForPage(pageParam, s.page + 1) : null,
    }
  })

  // A server refresh landed (whoever ran it: a rejected re-geocode leaves one owed, and the next action or the layout's settler settles it WITHOUT
  // the drawer's onGeocoded). The map pins are client state the refresh does not reach, and the shell unmounts the map in table view: drop the
  // module pin cache HERE (this component stays mounted) so a later switch back cannot serve a pre-refresh pin, and bump the signal for a mounted map.
  const [pinsReloadSignal, setPinsReloadSignal] = useState(0)
  const seenSections = useRef(props.sections)
  useEffect(() => {
    if (seenSections.current === props.sections) return
    seenSections.current = props.sections
    clearPinCache()
    setPinsReloadSignal((n) => n + 1)
  }, [props.sections])

  const serializedFilter = serializeDetachmentFilter(props.filter)
  const filterSummary = buildFilterSummary(props.filter, props.clientNames, props.groupNames)

  // A bulk write that REJECTS (network drop, a deploy invalidated the action id) may have landed in part: one breadcrumb and one safe refresh (h34),
  // then it is rethrown so the bar / dialog shows its own fixed sentence (never the exception text, and the signed-out note for a signed-out
  // rejection); a NEXT_REDIRECT is navigating away: quiet (a cancelled result: nothing is shown, selected or refreshed).
  // A signed-out rejection refreshes nothing: a session-less page read goes to /login and would lose what the dialog holds; the dialog keeps its input.
  // A returned result proves the server answered: settle a connection-lost toast / armed retry an earlier rejection left, and refresh a returned
  // error only when one is still owed (an ok result is repainted by its caller).
  const runBulkWrite = async (area: string, call: () => Promise<BulkResult>): Promise<BulkResult> => {
    let r: BulkResult
    try {
      r = await call()
    } catch (e) {
      if (isNextRedirect(e)) return { ok: true, cancelled: true }
      addBreadcrumbLazy('action.rejected', area)
      if (!isSignedOutRejection(e)) void safeRefresh()
      throw e
    }
    const owed = noteServerReached()
    if (!r.ok && owed) void safeRefresh()
    return r
  }

  // customConfirm: the shell calls onBulk directly (in filter mode too — the dialog replaces the shell's
  // filter confirm for these actions) and onBulk either applies at once (nothing to ask) or parks a resolver
  // that StatusBulkDialog settles on commit/cancel.
  const makeStatusAction = (target: DetachmentStatus, label: string, tone: 'primary' | 'warning' | 'neutral'): BulkAction => ({
    label,
    tone,
    customConfirm: true,
    onBulk: async (selection: BulkSelection): Promise<BulkResult> => {
      const count = selection.mode === 'ids'
        ? selection.ids.length
        : Math.max(0, props.totalMatching - selection.excludedIds.length)
      const decision = await decideStatusBulk(target, selection, count, {
        countDatedTerminated,
        applyBulk: (t, sel) => runBulkWrite('detachments:bulk-status', () => bulkUpdateDetachmentStatus(t, sel)),
      })
      if (decision.kind === 'done') {
        if (decision.result.ok && !decision.result.cancelled) void safeRefresh()
        return decision.result
      }
      setStatusDialog({ target, selection, count, datedCount: decision.datedCount })
      return new Promise<BulkResult>((resolve) => { statusResolverRef.current = resolve })
    },
  })

  // "Set min. exp." opens MinYearsBulkDialog (customConfirm → the shell calls
  // onBulk directly; onBulk parks a resolver the dialog settles on commit/cancel).
  const setMinYearsAction: BulkAction = {
    label: 'Set min. exp.',
    tone: 'neutral',
    customConfirm: true,
    onBulk: (selection: BulkSelection): Promise<BulkResult> => {
      const count = selection.mode === 'ids'
        ? selection.ids.length
        : Math.max(0, props.totalMatching - selection.excludedIds.length)
      setMinYearsDialogSel({ selection, count })
      return new Promise<BulkResult>((resolve) => { minYearsResolverRef.current = resolve })
    },
  }

  // "Clear min. exp." needs no extra input, so — like the status buttons — it
  // runs directly with no confirm dialog.
  const clearMinYearsAction: BulkAction = {
    label: 'Clear min. exp.',
    tone: 'neutral',
    onBulk: async (selection: BulkSelection): Promise<BulkResult> => {
      const r = await runBulkWrite('detachments:bulk-min-years', () => bulkSetDetachmentMinYears(null, selection))
      if (r.ok && !r.cancelled) void safeRefresh()
      return r
    },
  }

  const bulkActions: BulkActionConfig | undefined = props.canEdit ? {
    enabled: true,
    actions: [
      makeStatusAction('operational', '→ Operational', 'primary'),
      makeStatusAction('single_post', '→ Single Post', 'neutral'),
      makeStatusAction('terminated', '→ Terminated', 'warning'),
      setMinYearsAction,
      clearMinYearsAction,
    ],
    selectAllMatching: {
      totalMatching: props.totalMatching,
      filter: serializedFilter,
      filterSummary,
      noun: 'detachment',
      recount: (f) => recountDetachmentFilter(f),
      recountSelection: (s) => recountDetachmentSelection(s),
    },
    // Single shared undo handler for the whole bar (the shell contract only carries a token, not which
    // action produced it): min-years tokens are self-describing, everything else is a status batch whose
    // undo may restore only part of it — runBulkUndo toasts restored / skipped honestly.
    // runBulkUndo refreshes after the undo returned AND after it rejected ("Undo failed"), so this one goes through the reachability probe.
    onUndo: (undo: BulkUndo) => runBulkUndo(undo.token, () => { void safeRefresh() }),
  } : undefined

  const config: QueuePageConfig<DetachmentRow> = {
    title: 'Detachments',
    subtitle: 'Manage all security detachments.',
    storageKey: 'detachments',
    columnControls: true,
    savedViews: true,
    mobileViewToggle: true,
    mapView: { render: ({ serializedFilter }) => <MapViewDynamic serializedFilter={serializedFilter} canEdit={props.canEdit} canRoster={props.canRoster ?? false} canFileMovement={props.canFileMovement ?? false} accessibleLenses={props.accessibleLenses} heatSections={props.heatSections} troubleAccess={props.troubleAccess} pinsReloadSignal={pinsReloadSignal} /> },
    tableMinWidth: props.hasClientGroups ? '1420px' : '1288px', // base 1080 + Client ID (84) + Phone (124) + Group (132, only when Client Groups exist)
    // Fixed column geometry so the Active / Single Post / Terminated section
    // tables line their columns up identically (each section's auto-layout
    // table otherwise sizes columns to its own content — longer store names in
    // one section push its columns out of alignment with the others).
    fixedTableLayout: true,
    statusTaxonomy: DETACHMENT_TAXONOMY,
    allowedTransitions: {},
    transitionsRequiringReason: new Set<string>(),
    transitionsWithOptionalReason: new Set<string>(),
    columns: buildDetachmentColumns({ canEdit: props.canEdit, canRoster: props.canRoster ?? false, canFileMovement: props.canFileMovement ?? false, canMerge: props.canMerge ?? false, showClientGroup: props.hasClientGroups }),
    mobileFields: buildDetachmentMobileFields({ canEdit: props.canEdit, canRoster: props.canRoster ?? false, canFileMovement: props.canFileMovement ?? false, canMerge: props.canMerge ?? false }),
    filterConfig: {
      search: { placeholder: 'Search by name…', defaultValue: props.filter.q ?? '', label: 'Detachment' },
      extraSlots: (
        <DetachmentSecondaryFilters
          areas={props.areas}
          cities={props.cities}
          clients={props.clients}
          areaCounts={props.areaCounts}
          cityCounts={props.cityCounts}
          companyCounts={props.companyCounts}
          groups={props.groups}
          hasClientGroups={props.hasClientGroups}
          groupCounts={props.groupCounts}
          pinnedCount={props.pinnedCount}
          showMySites={props.showMySites}
        />
      ),
    },
    resultSummary: {
      sectionTotals: props.sections.map((s) => s.totalRows),
      activeFilters: props.activeFilters,
      clearAllHref: pathname,
      noun: 'detachment',
      grandTotal: props.grandTotal,
    },
    bulkActions,
    keyboardShortcuts: true,
    expandedContent: (row: DetachmentRow) => <DetachmentExpandedPanel id={row.id} name={row.name} />,
    onTransition: async () => ({ ok: true as const }),
    headerAction: (
      <div className="flex flex-wrap items-center gap-2">
        {props.canEdit && (
          <BulkSelectToggle
            bulkMode={bulkMode}
            onBulkModeChange={setBulkMode}
          />
        )}
        <ListExportMenu
          label="Detachments"
          csv={props.exportParams.status ? {
            filename: props.exportFilename,
            columns: props.exportColumns,
            fetchRows: () => exportDetachmentRows(props.exportParams),
          } : {
            // No status filter: the everyday call list leaves out terminated
            // sites; the full set (as the list shows it) is one item below.
            filename: props.exportFilename,
            columns: props.exportColumns,
            itemLabel: 'Download CSV (active sites)',
            fetchRows: () => exportDetachmentRows({ ...props.exportParams, active_only: '1' }),
          }}
          csvVariants={props.exportParams.status ? undefined : [{
            label: 'Download CSV (incl. terminated)',
            filename: props.exportFilename.replace(/\.csv$/, '') + '-all.csv',
            fetchRows: () => exportDetachmentRows(props.exportParams),
          }]}
        />
        {props.canEdit && (
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <button
                type="button"
                className={cn(TAP_MD, 'px-3 py-1.5 bg-white text-gray-700 text-sm font-medium rounded-lg border border-gray-300 hover:bg-gray-50 whitespace-nowrap inline-flex items-center gap-1.5')}
                title="Detachment maintenance tools"
              >
                <Wrench className="h-4 w-4" aria-hidden="true" /> Tools
                <ChevronDown className="h-4 w-4 text-gray-400" aria-hidden="true" />
              </button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" className="w-60">
              <DropdownMenuItem asChild>
                {/* tap-ok: asChild pair — the wrapping DropdownMenuItem primitive already carries TAP_MD + flex, merged onto this Link via Radix Slot */}
                <Link href="/dashboard/admin/clients/detachments/geocoding" title="Map accuracy — geocode detachments for the map view">
                  <span aria-hidden="true">📍</span> Geocoding
                </Link>
              </DropdownMenuItem>
              <DropdownMenuItem asChild>
                {/* tap-ok: asChild pair — the wrapping DropdownMenuItem primitive already carries TAP_MD + flex, merged onto this Link via Radix Slot */}
                <Link href={DATA_COMPLETENESS_HREF} title="Data completeness — fill missing detachment fields">
                  <span aria-hidden="true">🛠</span> Data completeness
                </Link>
              </DropdownMenuItem>
              <DropdownMenuItem asChild>
                {/* tap-ok: asChild pair — the wrapping DropdownMenuItem primitive already carries TAP_MD + flex, merged onto this Link via Radix Slot */}
                <Link href="/dashboard/admin/clients/detachments/maintenance/master-sheet" title="Master sheet check — pair sheet rows and import job specs">
                  <span aria-hidden="true">📋</span> Master sheet check
                </Link>
              </DropdownMenuItem>
              <DropdownMenuItem asChild>
                {/* tap-ok: asChild pair — the wrapping DropdownMenuItem primitive already carries TAP_MD + flex, merged onto this Link via Radix Slot */}
                <Link href="/dashboard/admin/clients/detachments/maintenance/idof-import" title="IDOF sheet import — backfill the IDOF MONITORING sheet history">
                  <span aria-hidden="true">📥</span> IDOF sheet import
                </Link>
              </DropdownMenuItem>
              <DropdownMenuItem asChild>
                {/* tap-ok: asChild pair — the wrapping DropdownMenuItem primitive already carries TAP_MD + flex, merged onto this Link via Radix Slot */}
                <Link href="/dashboard/admin/clients/detachments/maintenance/days-active-audit" title="Days-active audit — DAR posts with empty or thin days_active schedules">
                  <span aria-hidden="true">📅</span> Days-active audit
                </Link>
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        )}
        {props.canEdit && (
          <Link
            href="/dashboard/admin/clients/detachments/new"
            className={cn(TAP_MD, 'px-3 py-1.5 bg-blue-600 text-white text-sm font-medium rounded-lg hover:bg-blue-700 text-center whitespace-nowrap inline-flex items-center')}
          >
            + Add Detachment
          </Link>
        )}
      </div>
    ),
  }

  return (
    <>
      <QueuePageShell
        config={config}
        sections={sectionsForShell}
        getRowId={(r) => r.id}
        getRowKind={(r) => r.status}
        clearFiltersHref={pathname}
        searchValue={props.filter.q ?? ''}
        activePillId={null}
        detachmentId={null}
        onSearchCommit={(v) => pushParam('q', v || null)}
        onPillCommit={() => {}}
        onDetachmentCommit={() => {}}
        onPerPageCommit={(n) => pushParam('per_page', String(n))}
        bulkMode={bulkMode}
        sort={sort}
        onSortCommit={onSortCommit}
      />
      {minYearsDialogSel && (
        <MinYearsBulkDialog
          open
          selection={minYearsDialogSel.selection}
          capturedCount={minYearsDialogSel.count}
          filterSummary={filterSummary}
          recount={(s) => recountDetachmentSelection(s)}
          onApply={(minYears, selection) => runBulkWrite('detachments:bulk-min-years', () => bulkSetDetachmentMinYears(minYears, selection))}
          onResult={(r) => {
            minYearsResolverRef.current?.(r)
            minYearsResolverRef.current = null
            setMinYearsDialogSel(null)
            if (r.ok && !r.cancelled) void safeRefresh()
          }}
          onCancel={() => {
            minYearsResolverRef.current?.({ ok: true, cancelled: true })
            minYearsResolverRef.current = null
            setMinYearsDialogSel(null)
          }}
        />
      )}
      {statusDialog && (
        <StatusBulkDialog
          open
          target={statusDialog.target}
          selection={statusDialog.selection}
          capturedCount={statusDialog.count}
          datedCount={statusDialog.datedCount}
          filterSummary={filterSummary}
          today={today}
          recount={(s) => recountDetachmentSelection(s)}
          onApply={(t, s, o) => runBulkWrite('detachments:bulk-status', () => bulkUpdateDetachmentStatus(t, s, o))}
          onResult={(r) => {
            statusResolverRef.current?.(r)
            statusResolverRef.current = null
            setStatusDialog(null)
            if (r.ok && !r.cancelled) void safeRefresh()
          }}
          onCancel={() => {
            statusResolverRef.current?.({ ok: true, cancelled: true })
            statusResolverRef.current = null
            setStatusDialog(null)
          }}
        />
      )}
    </>
  )
}
