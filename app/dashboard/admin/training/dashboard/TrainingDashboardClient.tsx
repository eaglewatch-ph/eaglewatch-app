'use client'
// app/dashboard/admin/training/dashboard/TrainingDashboardClient.tsx
//
// The Training dashboard (HR Onboarding, Office staff, the supervisors' portal): the page heading, the result line and filters, the metric tiles,
// the module / track chips, then one section per state, each a ResponsiveTable with its pager.
//
// The server page ships the FULL det-scoped row set, so search / module / track / sort / section pages are applied here in memory and written to
// the URL shallow (no server round trip). The detachment picker alone narrows the server query, so it navigates. Every write goes through
// useUrlParams, so a chip clicked while the detachment is still loading keeps both. Metrics are recomputed from the filtered rows with the
// SERVER's `nowIso` so SSR and hydration agree (React #418).

import { useCallback, useEffect, useMemo, useRef, useState, useTransition } from 'react'
import { useSearchParams } from 'next/navigation'
import { Users, Clock, Award, TrendingUp, AlertTriangle, Loader2 } from 'lucide-react'
import { toast } from 'sonner'
import BulkSelectToggle from '@/components/admin/queue-page/BulkSelectToggle'
import { BulkSelectionProvider, useBulkSelection } from '@/components/admin/queue-page/BulkSelectionContext'
import PaginationFooter from '@/components/admin/queue-page/PaginationFooter'
import ResultSummary from '@/components/admin/queue-page/ResultSummary'
import SLAMetricStrip from '@/components/admin/queue-page/SLAMetricStrip'
import { bulkSelectionIds, type BulkSelection } from '@/components/admin/queue-page/bulk-selection'
import { BulkBar } from '@/components/admin/list/bulk'
import { FilterRow, SELECT_CLASS } from '@/components/admin/list/FilterRow'
import SectionPanel from '@/components/admin/list/SectionPanel'
import ResponsiveTable from '@/components/cards/responsive-table'
import MobileSort from '@/components/tables/MobileSortSelect'
import { ListExportMenu } from '@/components/dashboard/ListExportMenu'
import { BackToTop } from '@/components/ui/BackToTop'
import { Button } from '@/components/ui/button'
import { EmptyState } from '@/components/ui/empty-state'
import { LoadFailedAlert } from '@/components/ui/load-failed-alert'
import { PageHeading } from '@/components/ui/page-heading'
import type { TrainingDashboardModule, TrainingDashboardRow } from '@/lib/training/dashboard-loader'
import { buildTrainingDashboardMetrics } from '@/lib/training/dashboard-state'
import { buildModulePendingCounts } from '@/lib/training/module-progress'
import { parseSort, type SortState } from '@/lib/queue-page/sort'
import { sortTrainingRows } from '@/lib/training/dashboard-sort'
import { useUrlParams } from '@/lib/use-url-params'
import type { ColumnDef } from '@/lib/dashboard/csv-export'
import { addBreadcrumbLazy } from '@/lib/monitoring/sentry-lazy'
import { actionFailureText, maybeDoneText } from '@/lib/ui/failure-text'
import { isNextRedirect } from '@/lib/offline/queue-handlers'
import { TAP_MD, TAP_SELECT_MD } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'
import { phtDateOf } from '@/lib/datetime/pht'
import {
  TRAINING_STATE_TAXONOMY,
  modulesId,
  trainingColumnsFor,
  trainingRowId,
  trainingSortOptions,
  type NudgeState,
} from './training-dashboard-config'
import { nudgeTrainingSupervisor, bulkNudgeTrainingSupervisors } from './nudge-actions'
import { exportTrainingDashboardRows } from './export-actions'
import TrainingEmptyState from './TrainingEmptyState'
import TrainingModuleChips, { type TrackStat } from './TrainingModuleChips'
import TrainingModuleChecklist from './TrainingModuleChecklist'

const PER_PAGE = 25
/** Each section pages on its own URL param. */
const PAGE_PARAMS = TRAINING_STATE_TAXONOMY.map((t) => `${t.id}_page`)
/** Any filter or sort change starts every section at page 1 again. */
function dropPages(p: URLSearchParams) {
  for (const k of PAGE_PARAMS) p.delete(k)
}
const NO_LINKS = { employees: false, detachments: false }
const NOBODY: ReadonlySet<string> = new Set()

const METRIC_ICONS: Record<string, React.ReactNode> = {
  'In onboarding':   <Users className="h-3.5 w-3.5 text-info-fg" aria-hidden="true" />,
  'Office accounts': <Users className="h-3.5 w-3.5 text-info-fg" aria-hidden="true" />,
  'In progress':     <Clock className="h-3.5 w-3.5 text-muted-foreground" aria-hidden="true" />,
  'Completed (30d)': <Award className="h-3.5 w-3.5 text-success-fg" aria-hidden="true" />,
  'Completion rate': <TrendingUp className="h-3.5 w-3.5 text-info-fg" aria-hidden="true" />,
  'Stuck / overdue': <AlertTriangle className="h-3.5 w-3.5 text-danger-fg" aria-hidden="true" />,
}

// Training CSV row type — the export hands back full loader rows, so the
// per-module columns below can read `moduleProgress` directly.
type TrainingCsvRow = Pick<
  TrainingDashboardRow,
  'fullName' | 'guardCode' | 'detachmentName' | 'status' | 'curriculumName' | 'overallPct'
  | 'requiredModulesComplete' | 'requiredModulesTotal' | 'daysStuck' | 'state'
  | 'assignedAt' | 'completedAt' | 'lastActivityAt' | 'moduleProgress'
>

// CSV column definitions — `label` (not `header`) per lib/dashboard/csv-export.ts.
// String field keys where possible; the per-module columns below need a function
// (safe here — these are built inside this 'use client' module, so nothing
// crosses the RSC boundary).
const TRAINING_CSV_BASE_COLUMNS: ColumnDef<TrainingCsvRow>[] = [
  { label: 'Guard',              field: 'fullName' },
  { label: 'Guard code',         field: 'guardCode' },
  { label: 'Detachment',         field: 'detachmentName' },
  { label: 'Curriculum',         field: 'curriculumName' },
  { label: 'Onboarding status',  field: 'status' },
  { label: 'Progress %',         field: 'overallPct' },
  { label: 'Modules complete',   field: 'requiredModulesComplete' },
  { label: 'Modules total',      field: 'requiredModulesTotal' },
  { label: 'Days stuck',         field: 'daysStuck' },
  { label: 'State',              field: 'state' },
  { label: 'Assigned',           field: 'assignedAt' },
  { label: 'Completed',          field: 'completedAt' },
  { label: 'Last activity',      field: 'lastActivityAt' },
]

/**
 * One extra column per required module, so the spreadsheet answers "who owes me
 * Use of Force?" without re-filtering the page. Cell values:
 *   YYYY-MM-DD — completed on that date
 *   'Complete' — completed, but no contributing timestamp (a zero-step module)
 *   'Pending'  — not completed
 *   ''         — the module isn't part of THIS row's curriculum, so the question
 *                doesn't apply to this guard. Distinct from 'Pending' on purpose:
 *                a Foot Locker guard is not "pending" an Onboarding-track module.
 *
 * Columns are prefixed with the curriculum when more than one is on screen,
 * because two curricula can legitimately hold modules with the same title and a
 * duplicated header is unreadable in a spreadsheet.
 */
export function moduleCsvColumns(modules: TrainingDashboardModule[]): ColumnDef<TrainingCsvRow>[] {
  const multiCurriculum = new Set(modules.map((m) => m.curriculumId)).size > 1
  return modules.map((m) => ({
    label: multiCurriculum ? `${m.curriculumName} — ${m.title}` : m.title,
    field: (r: TrainingCsvRow) => {
      const entry = r.moduleProgress.find((e) => e.moduleId === m.id)
      if (!entry) return ''
      if (!entry.complete) return 'Pending'
      // Date-only slice of an ISO timestamp is UTC; anchor to PHT first so a
      // late-evening Manila completion doesn't report the previous day.
      return entry.completedAt ? phtDateOnly(entry.completedAt) : 'Complete'
    },
  }))
}

/** ISO timestamp → `YYYY-MM-DD` in Asia/Manila. `en-CA` yields ISO-ordered parts. */
function phtDateOnly(ts: string): string {
  return new Date(ts).toLocaleDateString('en-CA', {
    year: 'numeric', month: '2-digit', day: '2-digit', timeZone: 'Asia/Manila',
  })
}

type Props = {
  /** The FULL det-scoped row set — search / track / module filters are applied
   *  here in the client, not by the loader. Same payload as the unfiltered
   *  default view (which always shipped every row anyway). */
  rows: TrainingDashboardRow[]
  /** The server render instant. Client-side metric recomputation uses THIS
   *  (never Date.now()) so the SSR pass and hydration produce identical text —
   *  a client-side "now" straddling the Completed-30d boundary would differ
   *  between the two renders (React #418). */
  nowIso: string
  initialDetachment: string | null
  isAdminSurface: boolean
  /** Whether guard names / detachments link to their records: the viewer can open that section. Omitted = plain text. */
  links?: { employees: boolean; detachments: boolean }
  /** The list's read did not load: the heading and the slots still show, with an alert where the list would be. */
  loadFailed?: boolean
  /** Server-built content under the page heading (invite figures, the office page's explanation). */
  introSlot?: React.ReactNode
  noRequiredCurriculum?: boolean
  bulkInviteSlot?: React.ReactNode
  /** Prebuilt <TrainingCoveragePanel/> element from the server component.
   *  A prebuilt ELEMENT, never a render function — a function prop crossing the
   *  RSC boundary is not serializable and crashes at SSR render, which neither
   *  tsc nor vitest catches (CLAUDE.md → RSC serialization boundary check). */
  coverageSlot?: React.ReactNode
  /** Server-owned export scope. The live q / module / track filters are merged
   *  in client-side at download time — they change shallowly, so a
   *  server-rendered copy would go stale. */
  exportParams: { scope: string[] | null; detachmentId: string | null; audience?: 'guards' | 'office' }
  /** Chip row source — required published modules of the curricula on screen. */
  modules: TrainingDashboardModule[]
  /** Which cohort the rows describe. `office` is the head-office training-only
   *  records (see the Office staff lens). It suppresses every nudge affordance:
   *  a nudge notifies the guard's SUPERVISORS, and an office record has no
   *  detachment and therefore no supervisor to notify — the button could only
   *  ever fail. Defaults to the guard workforce. */
  audience?: 'guards' | 'office'
  /** canEditSection(access, 'training') — the edit axis the nudge actions' server
   *  gate (requireSectionEdit('training')) checks. The page itself is only
   *  view-gated, so a view-only training admin reaches this component; without
   *  this flag every nudge control would render and be denied. Fails closed
   *  (omitted = no nudge controls). */
  canEdit?: boolean
}

/** A nudge never reaches a row the person can no longer see: a filter change that takes a ticked row out of the list un-ticks it. */
function DropHiddenFromSelection({ visible }: { visible: ReadonlySet<string> }) {
  const { selected, setMany } = useBulkSelection()
  useEffect(() => {
    const gone = Object.keys(selected).filter((id) => !visible.has(id))
    if (gone.length > 0) setMany(gone.map((id) => ({ id, kind: '' })), false)
  }, [visible, selected, setMany])
  return null
}

export default function TrainingDashboardClient(props: Props) {
  const sp = useSearchParams()
  const { readParams, writeParams, hrefWith } = useUrlParams()
  // The detachment filter is the one real navigation: it re-runs the loader, so it shows as working.
  const [pending, startTransition] = useTransition()
  const [nudged, setNudged] = useState<Record<string, NudgeState>>({})
  const [bulkMode, setBulkMode] = useState(false)
  // `?row=` (the employee profile's "View module checklist") opens that row on arrival: read once, never written back.
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(() => new Set(sp.getAll('row')))
  /** The address the page was opened with; while it stands, the linked row's section shows the page holding it. Null once the person pages. */
  const [arrival, setArrival] = useState<string | null>(() => sp.toString())
  /** The last page turn made with a section's own pager, and the address it produced. Only that turn may move the window; Back/Forward forgets it. */
  const [turned, setTurned] = useState<{ id: string; at: string } | null>(null)
  useEffect(() => {
    const forget = () => setTurned(null)
    window.addEventListener('popstate', forget)
    return () => window.removeEventListener('popstate', forget)
  }, [])
  /** Complete, folded or open by the person's own click; `q` ties the choice to the search it was made under. */
  const [fold, setFold] = useState<{ q: string; open: boolean } | null>(null)
  const searchReset = useRef<(() => void) | null>(null)

  const q = sp.get('q') ?? ''
  const moduleId = sp.get('module')
  const trackId = sp.get('track')
  const sort: SortState = parseSort(sp.get('sort'))
  const audience = props.audience ?? 'guards'
  const office = audience === 'office'
  const nowMs = useMemo(() => new Date(props.nowIso).getTime(), [props.nowIso])

  const setQ = useCallback((v: string) => {
    writeParams((p) => { if (v) p.set('q', v); else p.delete('q'); dropPages(p) }, { shallow: true })
  }, [writeParams])
  const setModule = useCallback((id: string | null) => {
    writeParams((p) => { if (id) p.set('module', id); else p.delete('module'); dropPages(p) }, { push: true, shallow: true })
  }, [writeParams])
  const setTrack = useCallback((id: string | null) => {
    writeParams((p) => {
      if (id) p.set('track', id)
      else p.delete('track')
      // A module of another track cannot survive a track switch: the pair matches nothing.
      const active = p.get('module')
      if (id && active && props.modules.some((m) => m.id === active && m.curriculumId !== id)) p.delete('module')
      dropPages(p)
    }, { push: true, shallow: true })
  }, [writeParams, props.modules])
  const setSort = useCallback((next: SortState) => {
    writeParams((p) => { if (next) p.set('sort', `${next.key}:${next.dir}`); else p.delete('sort'); dropPages(p) }, { shallow: true })
  }, [writeParams])
  const onSort = (key: string) => {
    const dir = sort?.key !== key ? 'asc' : sort.dir === 'asc' ? 'desc' : null
    setSort(dir ? { key, dir } : null)
  }
  const pushDetachment = useCallback((id: string | null) => {
    startTransition(() => writeParams((p) => { if (id) p.set('det', id); else p.delete('det'); dropPages(p) }, { push: true }))
  }, [writeParams])
  // Shallow when possible; a navigation when a detachment (server-applied) is among what is cleared.
  const clearAllFilters = useCallback(() => {
    searchReset.current?.()
    const clear = (p: URLSearchParams) => { for (const k of ['q', 'module', 'track', 'sort']) p.delete(k); dropPages(p) }
    if (props.initialDetachment || readParams().get('det')) {
      startTransition(() => writeParams((p) => { clear(p); p.delete('det') }, { push: true }))
    } else {
      writeParams(clear, { push: true, shallow: true })
    }
  }, [props.initialDetachment, readParams, writeParams])

  // Order: q → track → (chip counts) → module. Each count is taken BEFORE the filter it drives, so picking one never zeroes its siblings.
  const qFiltered = useMemo(() => {
    const needle = q.trim().toLowerCase()
    if (!needle) return props.rows
    return props.rows.filter((r) => r.fullName.toLowerCase().includes(needle) || (r.guardCode ?? '').toLowerCase().includes(needle))
  }, [props.rows, q])
  const trackScoped = useMemo(() => (trackId ? qFiltered.filter((r) => r.curriculumId === trackId) : qFiltered), [qFiltered, trackId])
  const filteredRows = useMemo(
    () => (moduleId ? trackScoped.filter((r) => r.moduleProgress.some((e) => e.moduleId === moduleId && !e.complete)) : trackScoped),
    [trackScoped, moduleId],
  )

  // Every track on screen: from modules first (display order), then any curriculum present only in rows.
  const tracks = useMemo(() => {
    const m = new Map<string, string>()
    for (const mod of props.modules) if (!m.has(mod.curriculumId)) m.set(mod.curriculumId, mod.curriculumName)
    for (const r of props.rows) if (!m.has(r.curriculumId)) m.set(r.curriculumId, r.curriculumName)
    return [...m].map(([id, name]) => ({ id, name }))
  }, [props.modules, props.rows])
  const trackStats = useMemo(() => {
    const stats: Record<string, TrackStat> = {}
    for (const t of tracks) stats[t.id] = { pending: 0, total: 0, pct: 0 }
    for (const r of qFiltered) {
      const s = stats[r.curriculumId]
      if (!s) continue
      s.total += 1
      if (r.state !== 'complete') s.pending += 1
    }
    for (const s of Object.values(stats)) s.pct = s.total === 0 ? 0 : Math.round(((s.total - s.pending) / s.total) * 100)
    return stats
  }, [tracks, qFiltered])
  const visibleModules = useMemo(
    () => (trackId ? props.modules.filter((m) => m.curriculumId === trackId) : props.modules),
    [props.modules, trackId],
  )
  const modulePendingCounts = useMemo(() => buildModulePendingCounts(trackScoped, visibleModules), [trackScoped, visibleModules])

  const metrics = buildTrainingDashboardMetrics(
    filteredRows.map((r) => ({ employeeId: r.employeeId, state: r.state, enrollmentStatus: r.enrollmentStatus, completedAt: r.completedAt, overallPct: r.overallPct })),
    new Date(props.nowIso),
    audience,
  ).map((m) => ({ ...m, icon: METRIC_ICONS[m.label] }))

  // Sorted over the FULL filtered set, before it is split into sections and paged.
  const sortedRows = sortTrainingRows(filteredRows, sort)
  const tickable = useMemo(() => new Set(filteredRows.filter((r) => r.state !== 'complete').map(trainingRowId)), [filteredRows])

  // Nudges chase a guard through their supervisors: office records have none, and a view-only admin is refused by the server (edit axis).
  const canNudge = props.isAdminSurface && !office && Boolean(props.canEdit)

  const onNudge = useCallback(async (employeeId: string) => {
    const settle = (state: NudgeState) => setNudged((s) => ({ ...s, [employeeId]: state }))
    settle('sending')
    try {
      const r = await nudgeTrainingSupervisor(employeeId)
      settle(r.ok ? 'done' : 'error')
      if (!r.ok) toast.error(r.error)
    } catch (e) {
      if (isNextRedirect(e)) return
      addBreadcrumbLazy('action.rejected', 'training-dashboard:nudge')
      settle('error')
      toast.error(actionFailureText(e, maybeDoneText('Nudge', 'sent')))
    }
  }, [])

  const bulkActions = canNudge ? [{
    label: 'Nudge supervisors',
    tone: 'primary' as const,
    onBulk: async (selection: BulkSelection) => {
      // Row ids are `${employeeId}:${curriculumId}`: a guard picked via several rows gets one nudge.
      const ids = [...new Set((bulkSelectionIds(selection) ?? []).map((id) => id.split(':')[0]))]
      // Each call is caught on its own, so one that does not arrive cannot lose the others' results.
      const results = await Promise.all(ids.map(async (id) => {
        try {
          return await nudgeTrainingSupervisor(id)
        } catch (e) {
          if (isNextRedirect(e)) return { ok: false as const, error: '' }
          addBreadcrumbLazy('action.rejected', 'training-dashboard:bulk-nudge')
          return { ok: false as const, error: actionFailureText(e, maybeDoneText('Nudge', 'sent')) }
        }
      }))
      const skipped = results.flatMap((r, i) => (r.ok ? [] : [{ id: ids[i], reason: r.error, label: props.rows.find((x) => x.employeeId === ids[i])?.fullName }]))
      return { ok: true as const, applied: ids.length - skipped.length, skipped }
    },
  }] : []

  // "Nudge all N" on the active module or track chip: the guards matching every filter, once each. A bare track filter keeps finished rows, so drop them.
  const chipBulkNudge = useMemo(() => {
    if (!canNudge || (!moduleId && !trackId)) return undefined
    const pendingRows = moduleId ? filteredRows : filteredRows.filter((r) => r.state !== 'complete')
    const employeeIds = [...new Set(pendingRows.map((r) => r.employeeId))]
    const moduleTitle = moduleId ? (props.modules.find((m) => m.id === moduleId)?.title ?? null) : null
    return {
      guardCount: employeeIds.length,
      scopeKey: `${moduleId ?? ''}|${trackId ?? ''}|${[...employeeIds].sort().join(',')}`,
      run: () => bulkNudgeTrainingSupervisors(employeeIds, { kind: 'onboarding' as const, moduleTitle }),
    }
  }, [canNudge, moduleId, trackId, filteredRows, props.modules])

  // Removable chips on the result line. The hrefs are the fallback for a middle-click.
  const hrefWithout = (...keys: string[]) => hrefWith((p) => { for (const k of keys) p.delete(k); dropPages(p) })
  const activeFilters: { key: string; label: string; clearHref: string; onClear: () => void }[] = []
  if (q) activeFilters.push({ key: 'q', label: `“${q}”`, clearHref: hrefWithout('q'), onClear: () => setQ('') })
  if (props.initialDetachment) {
    // The detachment's name isn't a prop, but every row of a det-filtered set carries it.
    const label = props.rows.find((r) => r.detachmentId === props.initialDetachment)?.detachmentName ?? 'Detachment'
    activeFilters.push({ key: 'det', label, clearHref: hrefWithout('det'), onClear: () => pushDetachment(null) })
  }
  if (trackId) activeFilters.push({ key: 'track', label: `Track: ${tracks.find((t) => t.id === trackId)?.name ?? 'Track'}`, clearHref: hrefWithout('track', 'module'), onClear: () => setTrack(null) })
  if (moduleId) {
    const m = props.modules.find((x) => x.id === moduleId)
    activeFilters.push({ key: 'module', label: m ? `Pending: ${m.title}` : 'Pending module', clearHref: hrefWithout('module'), onClear: () => setModule(null) })
  }
  const filtersActive = activeFilters.length > 0

  const onToggle = useCallback((id: string) => setExpanded((prev) => { const next = new Set(prev); if (!next.delete(id)) next.add(id); return next }), [])
  const columns = trainingColumnsFor({
    audience, links: props.links ?? NO_LINKS, nowMs, isAdminSurface: props.isAdminSurface, canNudge, nudged, onNudge,
    bulk: canNudge && bulkMode, expanded, onToggle, sort, onSort,
  })

  const completeOpen = fold && fold.q === q ? fold.open : Boolean(q) || sp.has('complete_page')
  const linkedRow = arrival === sp.toString() ? sp.get('row') : null
  const goToPage = (id: string, n: number) => {
    setArrival(null)
    // Page 1 drops `complete_page`, which would otherwise fold the section under the person's thumb.
    if (id === 'complete') setFold({ q, open: true })
    const key = `${id}_page`
    writeParams((p) => {
      if (n <= 1) p.delete(key); else p.set(key, String(n))
      setTurned({ id, at: p.toString() })
    }, { push: true, shallow: true })
  }

  const listShown = !props.loadFailed && !props.noRequiredCurriculum
  const title = office ? 'Office staff training' : 'Onboarding & Training'
  const caption = office ? 'Admins and managers, enrolled in every track' : props.isAdminSurface ? 'All onboarding guards' : 'Your guards'

  return (
    <BulkSelectionProvider bulkMode={canNudge && bulkMode}>
      <div className="space-y-4">
        <PageHeading
          title={title}
          caption={caption}
          action={props.noRequiredCurriculum ? undefined : props.bulkInviteSlot}
          secondary={listShown && props.isAdminSurface ? (
            <>
              {canNudge && <BulkSelectToggle bulkMode={bulkMode} onBulkModeChange={setBulkMode} variant="outline" className="md:h-9" />}
              <ListExportMenu<TrainingCsvRow>
                label={title}
                triggerLabel="Export"
                csv={{
                  // Server-computed date (props.nowIso): the filename is a real DOM attribute.
                  filename: `${office ? 'training-office-staff' : 'training-dashboard'}-${phtDateOf(props.nowIso)}.csv`,
                  columns: [...TRAINING_CSV_BASE_COLUMNS, ...moduleCsvColumns(visibleModules)],
                  // Live filters merged at download time, so the CSV matches what is on screen.
                  fetchRows: async () => (await exportTrainingDashboardRows({ ...props.exportParams, q, moduleId, trackId })) as unknown as TrainingCsvRow[],
                }}
              />
            </>
          ) : undefined}
        />
        {props.introSlot}
        {props.noRequiredCurriculum && !props.loadFailed
          ? <TrainingEmptyState isAdminSurface={props.isAdminSurface} enrolledCount={props.rows.length} />
          : props.coverageSlot}
        {props.loadFailed && <LoadFailedAlert what="the training list" />}
        {listShown && (
          <div className="relative space-y-4" aria-busy={pending || undefined}>
            {pending && (
              <div className="absolute inset-0 z-20 flex items-start justify-center rounded-lg bg-background/60 pt-32">
                <span className="inline-flex items-center gap-2 rounded-full border bg-card px-4 py-2 text-sm font-medium shadow-sm" role="status">
                  <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
                  Loading detachment…
                </span>
              </div>
            )}
            <ResultSummary
              sectionTotals={[sortedRows.length]}
              activeFilters={activeFilters}
              clearAllHref={hrefWithout('q', 'det', 'module', 'track')}
              onClearAll={clearAllFilters}
              onBeforeClear={(key) => { if (key === 'q' || key === 'all') searchReset.current?.() }}
              noun="enrollment"
            />
            <FilterRow
              searchValue={q}
              searchPlaceholder={office ? 'Search name…' : 'Search guard or code…'}
              onSearchCommit={(v) => setQ(v.trim())}
              searchResetRef={searchReset}
              detachmentId={office ? undefined : props.initialDetachment}
              onDetachmentCommit={office ? undefined : pushDetachment}
            >
              {/* A twin of the track chips; with one track there is no choice and no control. */}
              {tracks.length > 1 && (
                <select value={trackId ?? ''} onChange={(e) => setTrack(e.currentTarget.value || null)} aria-label="Filter by track" className={cn(TAP_SELECT_MD, SELECT_CLASS, 'w-full min-w-0 sm:w-auto')}>
                  <option value="">All tracks</option>
                  {tracks.map((t) => <option key={t.id} value={t.id}>{t.name} ({trackStats[t.id]?.pending ?? 0} pending)</option>)}
                </select>
              )}
            </FilterRow>
            {/* Five tiles: one row from `lg`, set from here so the shared strip stays as other pages have it. */}
            <div className="lg:[&>div]:grid-cols-5"><SLAMetricStrip metrics={metrics} /></div>
            <TrainingModuleChips
              modules={visibleModules}
              pendingCounts={modulePendingCounts}
              activeModuleId={moduleId}
              onToggle={setModule}
              allTracks={tracks}
              trackStats={trackStats}
              activeTrackId={trackId}
              onTrackToggle={setTrack}
              busy={pending}
              bulkNudge={chipBulkNudge}
            />
            <div className="[&_select]:min-h-[44px]"><MobileSort options={trainingSortOptions(audience)} state={sort} setSort={setSort} /></div>
            {TRAINING_STATE_TAXONOMY.map((t) => {
              const all = sortedRows.filter((r) => r.state === t.id)
              const last = Math.max(1, Math.ceil(all.length / PER_PAGE))
              // An address naming no page opens the one holding the linked row. A page past the end (an old link, a narrower filter) shows the last page.
              const linkedAt = linkedRow ? all.findIndex((r) => trainingRowId(r) === linkedRow) : -1
              const asked = sp.get(`${t.id}_page`) ?? String(Math.floor(Math.max(0, linkedAt) / PER_PAGE) + 1)
              const page = Math.min(last, Math.max(1, parseInt(asked, 10) || 1))
              const rows = all.slice((page - 1) * PER_PAGE, page * PER_PAGE)
              const foldable = t.id === 'complete' && all.length > 0
              const open = !foldable || completeOpen
              return (
                <SectionPanel
                  key={t.id}
                  title={t.label}
                  count={all.length}
                  definition={t.definition}
                  tickRows={canNudge && t.selectable ? rows.map((r) => ({ id: trainingRowId(r), kind: r.state })) : undefined}
                >
                  {foldable && (
                    <Button type="button" variant="outline" className={cn(TAP_MD, open && 'mb-3')} aria-expanded={open} onClick={() => setFold({ q, open: !open })}>
                      {open ? 'Hide' : `Show ${all.length} finished`}
                    </Button>
                  )}
                  {open && (
                    <>
                      <ResponsiveTable
                        columns={columns}
                        rows={rows}
                        rowKey={trainingRowId}
                        cardVariant="list"
                        rowPadClass="py-3"
                        tableMinWidth={office ? '1200px' : '1400px'}
                        page={page}
                        holdScreen={!(turned?.id === t.id && turned.at === sp.toString())}
                        cardDetails={{ open: (r) => expanded.has(trainingRowId(r)), onToggle: (r) => onToggle(trainingRowId(r)) }}
                        expandedRow={(r) => (expanded.has(trainingRowId(r)) ? <div id={modulesId(r)}><TrainingModuleChecklist row={r} /></div> : null)}
                        emptyState={filtersActive
                          ? <EmptyState kind="no-match" message="No enrollments match these filters." onClearFilters={clearAllFilters} />
                          : <EmptyState kind="nothing-yet" message={t.empty} />}
                      />
                      {all.length > PER_PAGE && (
                        <div className="mt-3 overflow-hidden rounded-lg border">
                          {/* Paging is in memory: the "hrefs" are just the page numbers handed back to onNavigate. */}
                          <PaginationFooter
                            page={page} perPage={PER_PAGE} total={all.length}
                            prevHref={page > 1 ? String(page - 1) : null}
                            nextHref={page < last ? String(page + 1) : null}
                            onNavigate={(n) => goToPage(t.id, Number(n))}
                            perPageOptions={[PER_PAGE]} onPerPageChange={() => {}}
                          />
                        </div>
                      )}
                    </>
                  )}
                </SectionPanel>
              )
            })}
          </div>
        )}
      </div>
      <DropHiddenFromSelection visible={listShown ? tickable : NOBODY} />
      <BulkBar actions={bulkActions} />
      <BackToTop />
    </BulkSelectionProvider>
  )
}
