'use client'

import { useEffect, useMemo, useRef, useState, useTransition } from 'react'
import { usePathname, useSearchParams } from 'next/navigation'
import { toast } from 'sonner'
import ConfirmActionDialog from '@/components/ConfirmActionDialog'
import { isNextRedirect } from '@/lib/offline/queue-handlers'
import { addBreadcrumbLazy } from '@/lib/monitoring/sentry-lazy'
import ViewToggle from '@/components/ui/ViewToggle'
import CardColumnsControl from '@/components/admin/CardColumnsControl'
import SortControl from '@/components/admin/queue-page/SortControl'
import { useTableView } from '@/lib/use-table-view'
import { useCardColumns } from '@/lib/use-card-columns'
import { parseSort } from '@/lib/queue-page/sort'
import PaginationFooter from '@/components/admin/queue-page/PaginationFooter'
import SearchableSelect from '@/components/SearchableSelect'
import { TAP_MD } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'
import { useResetTimer } from '@/lib/hooks/use-reset-timer'
import { MonthlyCasesChart } from './MonthlyCasesChart'
import { TopLists } from './TopLists'
import { DeviationTable, RbtdTable, type TableSelection } from './CaseTables'
import { CaseDrawer, type DrawerCase } from './CaseDrawer'
import { DrawerActionSlot, RowKebab } from './CaseActionSlot'
import { CaseBulkBar, type BulkAction } from './CaseBulkBar'
import { BulkRecordActionDialog } from './BulkRecordActionDialog'
import { resolveSeedCase, caseIdOf } from './lib/seed-case'
import { filterDeviationRows, filterRbtdRows } from './lib/case-filters'
import { sortDeviationRows, sortRbtdRows, type CaseSort, type CaseSortKey } from './lib/case-sort'
import { partitionRecordActionEligibility } from './lib/bulk-eligibility'
import { mapDeviationRows, mapRbtdRows, exportColumns, exportFilename } from './lib/export-row-map'
import { downloadCSV } from '@/lib/dashboard/csv-export'
import { nudgeDisciplineCases, nudgeAllStalledCases, type BulkNudgeResult } from './nudge-actions'
import { isStalled } from '@/lib/dashboard/anomalies/rules/stalled-discipline-predicate'
import { summarizeBulkNudge } from './lib/nudge-result'
import { buildFilerOptions } from './lib/filer-options'
import { buildWorkbenchSearch, WORKBENCH_URL_KEYS } from './lib/workbench-url'
import { readWorkbenchPrefs, writeWorkbenchPrefs } from './lib/workbench-prefs'
import type { DeviationCaseRow, RbtdCaseRow, MonthlyCaseRow, TopListEntry, NudgeInfo, GuardExperienceInfo } from './lib/types'
import { actionFailureText } from '@/lib/ui/failure-text'

const deviationKey = (r: DeviationCaseRow) => `${r.kind}-${r.id}`

const PER_PAGE = 25
const PREFS_KEY = 'ewDisciplineWorkbenchFilters'

const DEV_STATUS_OPTIONS = [
  { value: '', label: 'All statuses' },
  // 'open' = the whole active queue: anything not yet actioned or voided
  // (i.e. for_ias_filing + needs_action). Matches the "Needs action" KPI/card rollup.
  { value: 'open', label: 'Open (unactioned)' },
  { value: 'for_ias_filing', label: 'For IAS filing' },
  { value: 'needs_action', label: 'Needs action' },
  // 'stalled' = non-voided IAS with no action filed > 2 days ago (the dashboard
  // anomaly's predicate). A one-click refinement of needs_action.
  { value: 'stalled', label: 'Stalled > 2 days' },
  { value: 'actioned', label: 'Actioned' },
  { value: 'voided', label: 'Voided' },
]
const SORT_OPTIONS = [
  { key: 'stalled', label: 'Days stalled' },
  { key: 'detachment', label: 'Detachment' },
]

/** Seed a CaseSort from a `?sort=key:dir` param, accepting only known keys. */
function seedSort(raw: string | null): CaseSort {
  const parsed = parseSort(raw)
  if (parsed && (parsed.key === 'stalled' || parsed.key === 'detachment')) {
    return { key: parsed.key, dir: parsed.dir }
  }
  return null
}
const SOURCE_OPTIONS = [
  { value: '', label: 'All sources' },
  { value: 'biometric', label: 'Biometric' },
  { value: 'single_post', label: 'Single-post' },
  { value: 'arrival', label: 'Arrival' },
  { value: 'deviation_queue', label: 'Deviation queue' },
  { value: 'awol', label: 'AWOL' },
  { value: 'manual', label: 'Manual' },
]

export function CaseExplorer({ today, deviationRows, rbtdRows, monthly, topDetachments, topSupervisors, userId, canEdit, windowTruncated = false, nudgeMap = {}, experienceYears = {} }: {
  today: string
  deviationRows: DeviationCaseRow[]
  rbtdRows: RbtdCaseRow[]
  monthly: MonthlyCaseRow[]
  topDetachments: TopListEntry[]
  topSupervisors: TopListEntry[]
  /** Current user id + discipline-edit right — threaded to the drawer's guard-explanation uploader. */
  userId: string
  canEdit: boolean
  /** True when the loaded window hit the per-source row cap, so the on-screen
   *  list is itself incomplete (gap A — the screen, not just the export). */
  windowTruncated?: boolean
  nudgeMap?: Record<string, NudgeInfo>
  /** Guard Experience — guardId -> {years, hasStart}, from v_guard_experience_days (page.tsx per-page join). */
  experienceYears?: Record<string, GuardExperienceInfo>
}) {
  // Deep-link seed: the DO home cards link here with ?tab/&status/&source/&case so
  // "View all" and per-row links land on the matching bucket/record. Only known values
  // are honoured. Both the filters AND the open drawer seed once from the URL here and
  // then mirror BACK to it (see the two history.replaceState effects below) so a filtered
  // view and an open case are each shareable / bookmarkable.
  const sp = useSearchParams()
  const pathname = usePathname()
  const seedStatus = sp.get('status') ?? ''
  const seedSource = sp.get('source') ?? ''
  // ?case=<iasRecordId> — resolve once from the loaded row windows; no-op if not found.
  // Depend on the extracted string, not `sp` (a fresh ReadonlyURLSearchParams ref each
  // render, which would defeat the memo). resolveSeedCase scans the FULL loaded window,
  // not the filtered subset, so a ?case= for a row the active filters hide still opens.
  const caseParam = sp.get('case')
  const seedCase = useMemo(
    () => resolveSeedCase(deviationRows, rbtdRows, caseParam),
    [deviationRows, rbtdRows, caseParam],
  )
  const [tab, setTab] = useState<'deviation' | 'rbtd'>(
    seedCase ? seedCase.tab : (sp.get('tab') === 'rbtd' ? 'rbtd' : 'deviation'),
  )
  const [q, setQ] = useState(sp.get('q') ?? '')
  const [statusFilter, setStatusFilter] = useState(DEV_STATUS_OPTIONS.some((o) => o.value === seedStatus) ? seedStatus : '')
  const [sourceFilter, setSourceFilter] = useState(SOURCE_OPTIONS.some((o) => o.value === seedSource) ? seedSource : '')
  const [detFilter, setDetFilter] = useState(sp.get('det') ?? '')
  const [supFilter, setSupFilter] = useState(sp.get('sup') ?? '')
  const [page, setPage] = useState(1)
  const [active, setActive] = useState<DrawerCase | null>(seedCase)
  const [view, changeView] = useTableView('ewDisciplineWorkbench')
  const [cardCols, setCardCols] = useCardColumns('ewDisciplineWorkbenchCols')
  const [sort, setSort] = useState<CaseSort>(() => seedSort(sp.get('sort')))
  const [copied, setCopied] = useState(false)
  const flashTimer = useResetTimer()
  const sortParam = sort ? `${sort.key}:${sort.dir}` : ''

  // Item 4 — row-selection state, per tab (deviation keys `${kind}-${id}`, rbtd `id`).
  // Bulk operations resolve these keys back to rows from the full loaded set.
  const [selDev, setSelDev] = useState<Set<string>>(() => new Set())
  const [selRbtd, setSelRbtd] = useState<Set<string>>(() => new Set())
  // Eligible IAS ids for the open "Record the same action" dialog (null = closed).
  const [bulkDialog, setBulkDialog] = useState<string[] | null>(null)
  function clearSelection() { setSelDev(new Set()); setSelRbtd(new Set()) }
  function toggleIn(setter: typeof setSelDev, key: string) {
    setter((prev) => { const next = new Set(prev); if (next.has(key)) next.delete(key); else next.add(key); return next })
  }
  function toggleAllPageIn(setter: typeof setSelDev, keys: string[], select: boolean) {
    setter((prev) => { const next = new Set(prev); for (const k of keys) { if (select) next.add(k); else next.delete(k) } return next })
  }

  // Item 3 — remember last-used filters in localStorage, but the URL ALWAYS wins:
  // capture (once, from the first render's params) whether the initial URL carried
  // any workbench param. We only hydrate from storage when it did not, so deep /
  // shared links override the stored value.
  const urlHadParamsRef = useRef<boolean | null>(null)
  if (urlHadParamsRef.current === null) {
    urlHadParamsRef.current = WORKBENCH_URL_KEYS.some((k) => !!sp.get(k)) || !!sp.get('case')
  }
  // A state flag (not a ref) so the persist effect only fires AFTER hydration has
  // committed — otherwise the mount-commit persist would overwrite stored prefs
  // with the empty default before the hydrate setState lands.
  const [hydrated, setHydrated] = useState(false)

  // Mirror the live filter state into the address bar so the workbench view is
  // shareable / bookmarkable. History API only (replaceState) — never
  // router.replace — because filtering is entirely client-side; a soft
  // navigation would re-run the server page and refetch every row just to
  // reflect a filter the browser already applied. Mirrors the StatusSection
  // ?row= pattern. `months` + the `case` drawer deep-link are preserved by the
  // merge helper. replaceState (not pushState) keeps filter tweaks out of the
  // back-button history, matching the admin filter-bar convention.
  useEffect(() => {
    const next = buildWorkbenchSearch(window.location.search, {
      tab, q, status: statusFilter, source: sourceFilter, det: detFilter, sup: supFilter, sort: sortParam,
    })
    if (next === window.location.search.replace(/^\?/, '')) return
    window.history.replaceState(null, '', next ? `${pathname}?${next}` : pathname)
  }, [tab, q, statusFilter, sourceFilter, detFilter, supFilter, sortParam, pathname])

  // Item 3 — hydrate from stored prefs once, after mount (SSR-safe), only when the
  // URL didn't carry workbench params. Sets `hydrated` so the persist effect can
  // start; runs once.
  useEffect(() => {
    if (hydrated) return
    if (!urlHadParamsRef.current) {
      const stored = readWorkbenchPrefs(PREFS_KEY)
      if (stored) {
        setTab(stored.tab); setQ(stored.q); setStatusFilter(stored.status)
        setSourceFilter(stored.source); setDetFilter(stored.det); setSupFilter(stored.sup)
        setSort(seedSort(stored.sort)); setPage(1)
      }
    }
    setHydrated(true)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  // Item 3 — persist the live filter state. Gated on `hydrated` so it never writes
  // the pre-hydration default over the stored prefs.
  useEffect(() => {
    if (!hydrated) return
    writeWorkbenchPrefs(PREFS_KEY, {
      tab, q, status: statusFilter, source: sourceFilter, det: detFilter, sup: supFilter, sort: sortParam,
    })
  }, [hydrated, tab, q, statusFilter, sourceFilter, detFilter, supFilter, sortParam])

  // Mirror the open drawer into `?case=` so an open case is shareable: opening a
  // row pushes its id, closing the drawer clears it. Same History-API approach as
  // the filter effect (no soft navigation). The two effects each touch only their
  // own keys and re-read the live `window.location.search`, so they compose: the
  // filter merge preserves `case`, and this one preserves the workbench keys.
  useEffect(() => {
    const params = new URLSearchParams(window.location.search)
    const current = params.get('case') ?? ''
    const next = active ? caseIdOf(active) : ''
    if (current === next) return
    if (next) params.set('case', next)
    else params.delete('case')
    const search = params.toString()
    window.history.replaceState(null, '', search ? `${pathname}?${search}` : pathname)
  }, [active, pathname])

  // Item 4 — clear selection whenever the filtered membership could change (tab or
  // any filter). Sort is deliberately excluded (it reorders, never changes which
  // rows are present), so re-sorting keeps the selection. Runs after mount only.
  const filterSig = `${tab}|${q}|${statusFilter}|${sourceFilter}|${detFilter}|${supFilter}`
  const prevSigRef = useRef<string | null>(null)
  useEffect(() => {
    if (prevSigRef.current === null) { prevSigRef.current = filterSig; return }
    if (prevSigRef.current !== filterSig) { prevSigRef.current = filterSig; clearSelection() }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [filterSig])

  const detOptions = useMemo(() => {
    const seen = new Map<string, string>()
    for (const r of [...deviationRows, ...rbtdRows]) if (r.detachmentId) seen.set(r.detachmentId, r.detachmentName)
    return [{ value: '', label: 'All detachments' }, ...[...seen].map(([value, label]) => ({ value, label }))]
  }, [deviationRows, rbtdRows])

  // Resolve the display name for the active filer filter by scanning loaded rows.
  const supName = useMemo(() => {
    if (!supFilter) return ''
    const devMatch = deviationRows.find((r) => r.filedById === supFilter)
    if (devMatch?.filedByName) return devMatch.filedByName
    const rbtdMatch = rbtdRows.find((r) => r.submittedById === supFilter)
    if (rbtdMatch?.submittedByName) return rbtdMatch.submittedByName
    return 'selected filer'
  }, [supFilter, deviationRows, rbtdRows])

  // Persistent "Filed by" typeahead options (deduped filers + per-filer count).
  const filerOptions = useMemo(() => buildFilerOptions(deviationRows, rbtdRows), [deviationRows, rbtdRows])
  // If a deep-linked ?sup= filer has no loaded rows (e.g. all their cases fell
  // outside the window), inject it so the select still shows the active value.
  const filerSelectOptions = useMemo(() => {
    if (supFilter && !filerOptions.some((o) => o.value === supFilter)) {
      return [...filerOptions, { value: supFilter, label: supName || 'selected filer' }]
    }
    return filerOptions
  }, [filerOptions, supFilter, supName])

  // Filtering is delegated to the shared pure module so the server-side
  // "Export current view" loader applies byte-for-byte the same rules.
  const filteredDev = useMemo(
    () => filterDeviationRows(deviationRows, { q, status: statusFilter, source: sourceFilter, det: detFilter, sup: supFilter }, today),
    [deviationRows, detFilter, sourceFilter, supFilter, statusFilter, q, today],
  )

  // RBTD rows have no status or source, so those filters never apply to them
  // (see rbtdRowMatches) — passed blank, so they are not deps either.
  const filteredRbtd = useMemo(
    () => filterRbtdRows(rbtdRows, { q, status: '', source: '', det: detFilter, sup: supFilter }),
    [rbtdRows, q, detFilter, supFilter],
  )

  // Item 5 — sort the filtered rows before pagination. A null sort is a no-op
  // (preserves the queries' newest-first order). Counts use the unsorted filtered
  // arrays (sort doesn't change membership).
  const sortedDev = useMemo(() => sortDeviationRows(filteredDev, sort, today), [filteredDev, sort, today])
  const sortedRbtd = useMemo(() => sortRbtdRows(filteredRbtd, sort, today), [filteredRbtd, sort, today])

  const rows = tab === 'deviation' ? sortedDev : sortedRbtd
  const total = rows.length
  const pageRows = rows.slice((page - 1) * PER_PAGE, page * PER_PAGE)

  // Item 4 — bulk-action wiring for the active tab. `pageKeys` drives the
  // header select-all; selection is resolved back to rows from the FULL loaded set.
  const pageKeys = tab === 'deviation'
    ? (pageRows as DeviationCaseRow[]).map(deviationKey)
    : (pageRows as RbtdCaseRow[]).map((r) => r.id)
  const buildSelection = (setter: typeof setSelDev, selected: Set<string>): TableSelection => ({
    selected,
    onToggle: (k) => toggleIn(setter, k),
    pageKeys,
    onToggleAllPage: (sel) => toggleAllPageIn(setter, pageKeys, sel),
  })

  const selectedDevRows = useMemo(() => deviationRows.filter((r) => selDev.has(deviationKey(r))), [deviationRows, selDev])
  const elig = useMemo(() => partitionRecordActionEligibility(selectedDevRows), [selectedDevRows])
  const stalledCount = useMemo(
    () => deviationRows.filter((r) => r.kind === 'ias' && r.iasId && isStalled(r.filedAt, r.actionTaken, today)).length,
    [deviationRows, today],
  )
  const selCount = tab === 'deviation' ? selDev.size : selRbtd.size

  function exportSelected() {
    const out = tab === 'deviation'
      ? mapDeviationRows(selectedDevRows, nudgeMap, experienceYears, window.location.origin)
      : mapRbtdRows(rbtdRows.filter((r) => selRbtd.has(r.id)), experienceYears, window.location.origin)
    downloadCSV(`${exportFilename}-selected-${today}.csv`, out, exportColumns)
  }

  // Nudge confirms. Each dialog has its own transition (a shared one would open the second already
  // "Nudging…" while the first runs). The selected-ids list is captured when the dialog opens and kept
  // apart from the open flag: the count in the title must equal what is sent, and must not blank while the
  // dialog fades out.
  const [nudgeSelOpen, setNudgeSelOpen] = useState(false)
  const [nudgeSelIds, setNudgeSelIds] = useState<string[]>([])
  const [nudgingSel, startNudgeSel] = useTransition()
  const [nudgeAllOpen, setNudgeAllOpen] = useState(false)
  const [nudgingAll, startNudgeAll] = useTransition()

  /** Toast the outcome of a bulk nudge from its COMPLETED counts (nudged / skipped / not sent), not the requested ones. */
  function reportNudge(res: Extract<BulkNudgeResult, { ok: true }>) {
    const { level, text } = summarizeBulkNudge(res)
    toast[level](text)
  }

  function openBulkNudge() {
    if (elig.eligibleIasIds.length === 0) return
    setNudgeSelIds(elig.eligibleIasIds)
    setNudgeSelOpen(true)
  }

  function confirmBulkNudge() {
    const iasIds = nudgeSelIds
    startNudgeSel(async () => {
      try {
        const res = await nudgeDisciplineCases({ iasIds })
        if (!res.ok) { toast.error(res.error); return }
        reportNudge(res)
        clearSelection()
      } catch (e) {
        if (isNextRedirect(e)) return // navigation in progress — no toast
        addBreadcrumbLazy('action.rejected', 'discipline:nudge-selected')
        toast.error(actionFailureText(e, 'Nudge failed — check your connection and try again.'))
      } finally {
        setNudgeSelOpen(false)
      }
    })
  }

  function openNudgeAll() {
    setNudgeAllOpen(true)
  }

  function confirmNudgeAll() {
    startNudgeAll(async () => {
      try {
        const res = await nudgeAllStalledCases()
        if (!res.ok) { toast.error(res.error); return }
        reportNudge(res)
      } catch (e) {
        if (isNextRedirect(e)) return // navigation in progress — no toast
        addBreadcrumbLazy('action.rejected', 'discipline:nudge-all')
        toast.error(actionFailureText(e, 'Nudge failed — check your connection and try again.'))
      } finally {
        setNudgeAllOpen(false)
      }
    })
  }

  const bulkActions: BulkAction[] = tab === 'deviation'
    ? [
        // "Record action" mutates case outcomes and "Nudge selected" notifies the
        // discipline team (requireDisciplineEditor) → both edit-gated. Export is
        // available to read-only discipline viewers too.
        ...(canEdit ? [{
          key: 'record', label: 'Record action', tone: 'primary' as const,
          disabled: elig.hasIncompatibleKind || elig.eligibleCount === 0,
          disabledReason: elig.hasIncompatibleKind
            ? 'Deselect flagged (not-yet-filed) cases to record an action.'
            : 'Select unactioned IAS cases to record an action.',
          onRun: () => setBulkDialog(elig.eligibleIasIds),
        }, {
          key: 'nudge', label: 'Nudge selected', tone: 'amber' as const,
          disabled: elig.eligibleCount === 0,
          disabledReason: 'Select unactioned IAS cases to nudge.',
          onRun: openBulkNudge,
        }] : []),
        { key: 'export', label: 'Export selected', onRun: exportSelected },
      ]
    : [
        { key: 'export', label: 'Export selected', onRun: exportSelected },
      ]

  const bulkHint = tab === 'deviation' && selCount > 0 && (elig.hasIncompatibleKind || elig.eligibleCount < elig.totalCount)
    ? `${elig.eligibleCount} of ${elig.totalCount} eligible for actions`
    : undefined

  function resetPage<T>(fn: (v: T) => void) { return (v: T) => { fn(v); setPage(1) } }
  function switchTab(t: 'deviation' | 'rbtd') { setTab(t); setPage(1) }
  // TopLists pick jumps to the deviation tab; the in-row/in-drawer picks keep the
  // current tab (the filer + detachment filters apply to both tabs).
  function pickDetachment(id: string) { setDetFilter(id); setTab('deviation'); setPage(1) }
  function pickDetachmentInline(id: string) { setDetFilter(id); setPage(1) }
  function pickSupervisor(id: string) { setSupFilter(id); setPage(1) }

  // Item 5 — SortControl dispatch. A fresh pick of 'stalled' defaults to desc
  // (most-stalled-first, the useful default); subsequent clicks toggle normally.
  function commitSort(key: string | null, dir: 'asc' | 'desc' | null) {
    if (!key || !dir) { setSort(null); setPage(1); return }
    const isNew = sort?.key !== key
    const finalDir = isNew && key === 'stalled' ? 'desc' : dir
    setSort({ key: key as CaseSortKey, dir: finalDir }); setPage(1)
  }

  const hasActiveFilters = !!(q || statusFilter || sourceFilter || detFilter || supFilter)

  // Reset every workbench filter (incl. the active tab) back to its default. The
  // filter-mirror effect then strips the owned keys from the URL — `months` and an
  // open `case=` drawer are preserved (clearing filters changes neither the window
  // nor what's open).
  function clearAllFilters() {
    setTab('deviation'); setQ(''); setStatusFilter(''); setSourceFilter(''); setDetFilter(''); setSupFilter(''); setSort(null); setPage(1)
  }

  // Copy a shareable link to the current view. Build the URL from live state via the
  // same merge helper (robust even before the mirror effect has flushed), reflect it
  // in the address bar, and copy to the clipboard — mirrors the Showcase ShareControls
  // pattern. `months` + an open `case=` are carried over by the merge helper.
  function copyViewLink() {
    const search = buildWorkbenchSearch(window.location.search, {
      tab, q, status: statusFilter, source: sourceFilter, det: detFilter, sup: supFilter, sort: sortParam,
    })
    const url = `${window.location.origin}${pathname}${search ? `?${search}` : ''}`
    window.history.replaceState(null, '', url)
    void navigator.clipboard?.writeText(url).then(() => {
      setCopied(true)
      flashTimer.after(() => setCopied(false), 1_800)
    })
  }

  return (
    <div className="space-y-6">
      {/* Analytics row */}
      <div className="grid lg:grid-cols-3 gap-4">
        <div className="lg:col-span-2 min-w-0"><MonthlyCasesChart rows={monthly} /></div>
        <TopLists detachments={topDetachments} supervisors={topSupervisors} onPickDetachment={pickDetachment} onPickSupervisor={pickSupervisor} />
      </div>

      {/* Workbench card */}
      <div className="rounded-xl border border-gray-200 bg-white">
        <div className="flex flex-wrap items-center gap-2 p-3 border-b">
          <div className="inline-flex rounded-lg border p-0.5 text-sm">
            <button onClick={() => switchTab('deviation')} className={cn(TAP_MD, `px-3 py-1 rounded-md ${tab === 'deviation' ? 'bg-gray-900 text-white' : 'text-gray-600'}`)}>Manpower Deviation · {filteredDev.length}</button>
            <button onClick={() => switchTab('rbtd')} className={cn(TAP_MD, `px-3 py-1 rounded-md ${tab === 'rbtd' ? 'bg-gray-900 text-white' : 'text-gray-600'}`)}>RBTD cases · {filteredRbtd.length}</button>
          </div>
          <div className="flex-1" />
          {canEdit && tab === 'deviation' && stalledCount > 0 && (
            <button
              type="button"
              onClick={openNudgeAll}
              disabled={nudgingAll}
              title="Nudge the discipline team about every currently-stalled case (including any outside this month window)"
              className={cn(TAP_MD, 'inline-flex items-center gap-1.5 rounded-md border border-amber-300 bg-amber-50 px-3 py-1.5 text-sm font-medium text-amber-800 transition-colors hover:bg-amber-100 disabled:opacity-50')}
            >
              🔔 Nudge all stalled
            </button>
          )}
          <SortControl options={SORT_OPTIONS} sort={sort} onSortCommit={commitSort} />
          {view === 'cards' && <CardColumnsControl value={cardCols} onChange={setCardCols} />}
          <ViewToggle view={view} onChange={changeView} />
        </div>

        <div className="flex flex-wrap items-center gap-2 p-3 border-b">
          <input value={q} onChange={(e) => resetPage(setQ)(e.target.value)} placeholder="Search guard, blotter, detachment…"
            className={cn(TAP_MD, 'flex-1 min-w-[200px] rounded-md border px-3 py-1.5 text-base md:text-sm')} aria-label="Search cases" />
          {tab === 'deviation' && (
            <>
              <div className="w-44"><SearchableSelect value={statusFilter} onChange={resetPage(setStatusFilter)} options={DEV_STATUS_OPTIONS} placeholder="All statuses" ariaLabel="Status" /></div>
              <div className="w-44"><SearchableSelect value={sourceFilter} onChange={resetPage(setSourceFilter)} options={SOURCE_OPTIONS} placeholder="All sources" ariaLabel="Source" /></div>
            </>
          )}
          <div className="w-52"><SearchableSelect value={detFilter} onChange={resetPage(setDetFilter)} options={detOptions} placeholder="All detachments" ariaLabel="Detachment" /></div>
          <div className="w-52"><SearchableSelect value={supFilter} onChange={resetPage(setSupFilter)} options={filerSelectOptions} placeholder="All filers" ariaLabel="Filed by" /></div>
          {hasActiveFilters && (
            <button
              type="button"
              onClick={clearAllFilters}
              className={cn(TAP_MD, 'rounded-md border border-gray-200 bg-white px-3 py-1.5 text-sm font-medium text-gray-600 shadow-sm transition-colors hover:bg-gray-50 hover:text-gray-900')}
            >
              Clear filters
            </button>
          )}
          <button
            type="button"
            onClick={copyViewLink}
            title="Copy a shareable link to this filtered view"
            className={cn(TAP_MD, 'inline-flex items-center gap-1.5 rounded-md border border-gray-200 bg-white px-3 py-1.5 text-sm font-medium text-gray-600 shadow-sm transition-colors hover:bg-gray-50 hover:text-gray-900')}
          >
            {copied ? (
              <>
                <svg xmlns="http://www.w3.org/2000/svg" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M20 6 9 17l-5-5"/></svg>
                Copied
              </>
            ) : (
              <>
                <svg xmlns="http://www.w3.org/2000/svg" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M4 12v8a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-8"/><polyline points="16 6 12 2 8 6"/><line x1="12" x2="12" y1="2" y2="15"/></svg>
                Copy link
              </>
            )}
          </button>
        </div>

        {/* Gap A — the on-screen list itself is capped per source (500/type, FETCH_CAP
            in queries.ts). When the window exceeds that, say so rather than silently
            dropping older cases — narrow the window/filters or export to reach more. */}
        {windowTruncated && (
          <div className="px-3 py-2 text-xs text-amber-800 bg-amber-50 border-b border-amber-100">
            This window has more cases than the workbench loads — only the most recent
            <span className="font-medium"> 500 per type</span> are shown. Narrow the month window or filters to
            see older cases; the CSV / PDF export reaches up to 5,000 per type.
          </div>
        )}

        {total === 0 ? (
          <EmptyState
            tab={tab}
            hasFilters={hasActiveFilters}
            otherTabCount={tab === 'deviation' ? filteredRbtd.length : filteredDev.length}
            otherTabLabel={tab === 'deviation' ? 'RBTD' : 'Manpower Deviation'}
            onSwitchTab={() => switchTab(tab === 'deviation' ? 'rbtd' : 'deviation')}
            onClearFilters={clearAllFilters}
            activeFilerName={supFilter ? supName : ''}
          />
        ) : (
          <>
            {tab === 'deviation'
              ? <DeviationTable rows={pageRows as DeviationCaseRow[]} today={today} view={view} cardColumns={cardCols} onOpen={(row) => setActive({ tab: 'deviation', row })} onPickFiler={pickSupervisor} onPickDetachment={pickDetachmentInline} kebabSlot={RowKebab} selection={buildSelection(setSelDev, selDev)} nudgeMap={nudgeMap} experienceYears={experienceYears} />
              : <RbtdTable rows={pageRows as RbtdCaseRow[]} today={today} view={view} cardColumns={cardCols} onOpen={(row) => setActive({ tab: 'rbtd', row })} onPickFiler={pickSupervisor} onPickDetachment={pickDetachmentInline} selection={buildSelection(setSelRbtd, selRbtd)} experienceYears={experienceYears} />}
            <div className="px-3 pb-3">
              <PaginationFooter
                page={page}
                perPage={PER_PAGE}
                total={total}
                prevHref={page > 1 ? 'prev' : null}
                nextHref={page * PER_PAGE < total ? 'next' : null}
                perPageOptions={[PER_PAGE]}
                onPerPageChange={() => {}}
                onNavigate={(href) => setPage((p) => href === 'prev' ? p - 1 : href === 'next' ? p + 1 : p)}
                alwaysShow
              />
            </div>
          </>
        )}
      </div>

      <CaseDrawer active={active} today={today} onClose={() => setActive(null)} onPickFiler={pickSupervisor} onPickDetachment={pickDetachmentInline} userId={userId} canEdit={canEdit} actionSlot={(a, t) => DrawerActionSlot(a, t, canEdit, nudgeMap)} />

      {/* Item 4 — bulk-action bar (per active tab) + the "Record the same action" dialog.
          Shown for viewers too (Export / Nudge); "Record action" is edit-gated above. */}
      <CaseBulkBar count={selCount} actions={bulkActions} onClear={clearSelection} hint={bulkHint} />
      {bulkDialog && (
        <BulkRecordActionDialog
          iasIds={bulkDialog}
          onClose={() => setBulkDialog(null)}
          onApplied={() => setSelDev(new Set())}
        />
      )}
      <ConfirmActionDialog
        open={nudgeSelOpen}
        onOpenChange={setNudgeSelOpen}
        title={`Nudge the discipline team about ${nudgeSelIds.length} selected case${nudgeSelIds.length === 1 ? '' : 's'}?`}
        description="Cases that are not stalled, are on cooldown or are already actioned are skipped."
        confirmLabel="Nudge"
        pendingLabel="Nudging…"
        pending={nudgingSel}
        onConfirm={confirmBulkNudge}
      />
      <ConfirmActionDialog
        open={nudgeAllOpen}
        onOpenChange={setNudgeAllOpen}
        title="Nudge the discipline team about all currently-stalled cases?"
        description="This includes any stalled case outside the current month window."
        confirmLabel="Nudge"
        pendingLabel="Nudging…"
        pending={nudgingAll}
        onConfirm={confirmNudgeAll}
      />
    </div>
  )
}

function EmptyState({ tab, hasFilters, otherTabCount, otherTabLabel, onSwitchTab, onClearFilters, activeFilerName }: {
  tab: 'deviation' | 'rbtd'
  hasFilters: boolean
  otherTabCount: number
  otherTabLabel: string
  onSwitchTab: () => void
  onClearFilters: () => void
  activeFilerName: string
}) {
  if (hasFilters) return (
    <div className="p-10 text-center">
      <p className="text-sm text-gray-400">No cases match the current filters.</p>
      <div className="mt-3 flex flex-col items-center gap-2">
        {otherTabCount > 0 && (
          <button
            onClick={onSwitchTab}
            className={cn(TAP_MD, 'inline-flex items-center gap-1 text-sm text-indigo-600 hover:underline focus:outline-none focus:ring-2 focus:ring-indigo-400 rounded')}
          >
            {activeFilerName ? `${activeFilerName} has ` : ''}
            {otherTabCount} matching {otherTabLabel} case{otherTabCount === 1 ? '' : 's'} →
          </button>
        )}
        <button
          onClick={onClearFilters}
          className={cn(TAP_MD, 'text-sm text-gray-500 hover:text-gray-800 hover:underline focus:outline-none focus:ring-2 focus:ring-indigo-400 rounded')}
        >
          Clear all filters
        </button>
      </div>
    </div>
  )
  return (
    <div className="p-10 text-center">
      <p className="text-sm font-medium text-gray-600">No discipline cases in this period</p>
      <p className="text-xs text-gray-400 mt-1 max-w-md mx-auto">
        {tab === 'deviation'
          ? 'Manpower Deviation cases appear here when a flagged deviation is escalated or an IAS form is filed.'
          : 'RBTD cases appear here when a back-to-duty movement is marked as a discipline case.'}
      </p>
      <div className="flex justify-center gap-3 mt-4 text-sm">
        <a href="/dashboard/admin/deployment/guard-movement" className={cn(TAP_MD, 'inline-flex items-center text-indigo-600 hover:underline')}>Guard Movements</a>
        <a href="/dashboard/admin/manhour/manpower-deviation" className={cn(TAP_MD, 'inline-flex items-center text-indigo-600 hover:underline')}>Manpower Deviation</a>
        <a href="/dashboard/admin/manhour/biometrics" className={cn(TAP_MD, 'inline-flex items-center text-indigo-600 hover:underline')}>Biometrics Audit</a>
      </div>
    </div>
  )
}
