'use client'
// app/dashboard/admin/training/dashboard/TrainingDashboardClient.tsx
//
// Client wrapper for the HR Training Dashboard queue-page shell.
// Owns: filter state (client-side), URL param sync, nudge state, export menu,
// bulk-invite slot.
//
// ── Client-side filtering + shallow URL sync ────────────────────────────────
// The server page ships the FULL det-scoped row set (with per-module
// progress), so search / module chip / track chip / sort / section paging are
// all pure in-memory operations. They used to round-trip through router.push
// on a force-dynamic page — re-running the whole loader fan-out (view scan,
// employee lookup, five activity tables) plus the bulk-invite and coverage
// queries, several seconds per pill click, with no feedback beyond a dimmed
// chip row. Now they write the URL with the native History API
// (window.history.pushState / replaceState), which Next syncs into
// useSearchParams WITHOUT a navigation — the filter applies in the same
// frame, and the URL stays shareable / bookmarkable exactly as before.
//
// The ONE filter that still navigates is the detachment picker: it genuinely
// narrows the server query (and the payload), so it keeps router.push inside
// a transition — whose pending state now dims the whole table under a visible
// spinner instead of silently hanging.
//
// Convention notes: pushState for discrete filter toggles (module / track /
// paging — back-button steps back through them, matching the old router.push
// behaviour), replaceState for search keystrokes and sort (matching the admin
// filter-bar convention of keeping tweaks out of history). Metrics are
// recomputed client-side from the filtered rows with the SERVER's `nowIso` so
// SSR and hydration agree (React #418).

import { useCallback, useMemo, useState, useTransition } from 'react'
import { useRouter, useSearchParams, usePathname } from 'next/navigation'
import { Bell, Check, Users, Clock, Award, TrendingUp, AlertTriangle, Loader2 } from 'lucide-react'
import BulkSelectToggle from '@/components/admin/queue-page/BulkSelectToggle'
import QueuePageShell from '@/components/admin/queue-page/QueuePageShell'
import { ListExportMenu } from '@/components/dashboard/ListExportMenu'
import type { MetricCardSpec } from '@/components/admin/queue-page/types'
import type { BulkSelection } from '@/components/admin/queue-page/bulk-selection'
import { bulkSelectionIds } from '@/components/admin/queue-page/bulk-selection'
import type { TrainingDashboardModule, TrainingDashboardRow } from '@/lib/training/dashboard-loader'
import { buildTrainingDashboardMetrics } from '@/lib/training/dashboard-state'
import { buildModulePendingCounts } from '@/lib/training/module-progress'
import { parseSort } from '@/lib/queue-page/sort'
import { sortTrainingRows } from '@/lib/training/dashboard-sort'
import {
  buildTrainingDashboardConfig,
  TRAINING_STATE_TAXONOMY,
  StatePill,
} from './training-dashboard-config'
import { nudgeTrainingSupervisor, bulkNudgeTrainingSupervisors } from './nudge-actions'
import { exportTrainingDashboardRows } from './export-actions'
import TrainingEmptyState from './TrainingEmptyState'
import TrainingModuleChips, { type TrackStat } from './TrainingModuleChips'
import TrainingModuleChecklist from './TrainingModuleChecklist'
import type { ColumnDef } from '@/lib/dashboard/csv-export'
import { CertificateLink } from '@/components/training/CertificateLink'
import { cn } from '@/lib/utils'
import { TAP_MD, TAP_SELECT_MD } from '@/lib/ui/tap-target'
import { phtDateOf } from '@/lib/datetime/pht'

const PER_PAGE = 25

// Per-section page params — each section paginates independently via the URL.
// Mirrors the sibling Refreshers lens. Rows are all in memory, so the slice is
// client-side; what matters is that the hrefs exist at all — before this, every
// section hard-sliced to the first 25 rows with null prev/next, so rows 26+
// were unreachable with no indication they existed.
const PAGE_PARAM: Record<string, string> = {
  overdue: 'overdue_page',
  due_soon: 'due_soon_page',
  on_track: 'on_track_page',
  complete: 'complete_page',
}

// Lucide glyph per KPI card — attached here (client) so the pure metrics
// helper stays JSX-free. Keyed by the label set in buildTrainingDashboardMetrics.
const METRIC_ICONS: Record<string, React.ReactNode> = {
  'In onboarding':   <Users className="h-3.5 w-3.5 text-indigo-500" />,
  'Office accounts': <Users className="h-3.5 w-3.5 text-indigo-500" />,
  'In progress':     <Clock className="h-3.5 w-3.5 text-slate-400" />,
  'Completed (30d)': <Award className="h-3.5 w-3.5 text-emerald-500" />,
  'Completion rate': <TrendingUp className="h-3.5 w-3.5 text-indigo-500" />,
  'Stuck / overdue': <AlertTriangle className="h-3.5 w-3.5 text-red-500" />,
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
  /** Whether the VIEWER is an admin (can open admin pages). Gates the mobile
   *  card's name/detachment hyperlinks. Defaults to isAdminSurface; the
   *  supervisor portal passes the real viewer-admin flag so an admin browsing
   *  the portal still gets links while real supervisors get plain text. */
  canLinkAdmin?: boolean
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

export default function TrainingDashboardClient(props: Props) {
  const router = useRouter()
  const pathname = usePathname()
  const sp = useSearchParams()
  // Pending state for the ONLY remaining server round-trip: the detachment
  // filter. Drives the full-table overlay below — a det change re-runs the
  // whole loader fan-out and must read as "working", not "frozen".
  const [pending, startTransition] = useTransition()
  const [nudged, setNudged] = useState<Record<string, 'sending' | 'done' | 'error'>>({})
  const [bulkMode, setBulkMode] = useState(false)

  // ── URL-backed filter state (client-applied) ──────────────────────────────
  // useSearchParams is the single source of truth; Next keeps it in sync with
  // native history.pushState/replaceState writes, so these update in the same
  // frame as a chip click with no navigation. On the SSR pass of this dynamic
  // page it reads the request URL, so a deep link renders pre-filtered.
  const q = sp.get('q') ?? ''
  const moduleId = sp.get('module')
  const trackId = sp.get('track')
  const sort = parseSort(sp.get('sort'))
  const audience = props.audience ?? 'guards'
  const now = useMemo(() => new Date(props.nowIso), [props.nowIso])

  // Shallow URL writer. Reads window.location.search (not the hook) so two
  // writes in one frame can't clobber each other — pushState is synchronous,
  // so the second write always sees the first. Event-handler only (no window
  // during render). Any filter change invalidates every section's page cursor
  // — page 3 of the old filtering is meaningless in the new one.
  const writeShallow = useCallback(
    (mutate: (p: URLSearchParams) => void, opts?: { push?: boolean }) => {
      const next = new URLSearchParams(window.location.search)
      mutate(next)
      for (const t of TRAINING_STATE_TAXONOMY) next.delete(PAGE_PARAM[t.id] ?? `${t.id}_page`)
      const qs = next.toString()
      const href = qs ? `${pathname}?${qs}` : pathname
      if (opts?.push) window.history.pushState(null, '', href)
      else window.history.replaceState(null, '', href)
    },
    [pathname],
  )

  const setModule = useCallback((id: string | null) => {
    writeShallow((p) => { if (id) p.set('module', id); else p.delete('module') }, { push: true })
  }, [writeShallow])

  const setTrack = useCallback((id: string | null) => {
    writeShallow((p) => {
      if (id) p.set('track', id)
      else p.delete('track')
      // A module pill from another track can't survive a track switch — the
      // combination matches nothing and would strand the user on empty tables.
      const activeModule = p.get('module')
      if (id && activeModule) {
        const m = props.modules.find((x) => x.id === activeModule)
        if (m && m.curriculumId !== id) p.delete('module')
      }
    }, { push: true })
  }, [writeShallow, props.modules])

  const setQ = useCallback((v: string) => {
    writeShallow((p) => { if (v) p.set('q', v); else p.delete('q') })
  }, [writeShallow])

  const onSortCommit = useCallback(
    (key: string | null, dir: 'asc' | 'desc' | null) => {
      writeShallow((p) => { if (!key || !dir) p.delete('sort'); else p.set('sort', `${key}:${dir}`) })
    },
    [writeShallow],
  )

  // Section prev/next — the shell hands back the href we built in hrefFor;
  // adopting it shallowly turns paging into an in-memory slice. pushState so
  // the back button walks pages, like the router.push it replaces.
  const onPageNavigate = useCallback((href: string) => {
    window.history.pushState(null, '', href)
  }, [])

  // The detachment filter is the one real navigation left: it narrows the
  // server query itself. Built from window.location.search so the shallow
  // params (q / module / track / sort) it must carry are never stale.
  const pushDetachment = useCallback(
    (id: string | null) => {
      const next = new URLSearchParams(window.location.search)
      if (id) next.set('det', id)
      else next.delete('det')
      for (const t of TRAINING_STATE_TAXONOMY) next.delete(PAGE_PARAM[t.id] ?? `${t.id}_page`)
      const qs = next.toString()
      startTransition(() => router.push(qs ? `${pathname}?${qs}` : pathname, { scroll: false }))
    },
    [router, pathname],
  )

  // Clear-everything: shallow when possible; a real navigation only when the
  // detachment filter (server-applied) is among what's being cleared.
  const clearAllFilters = useCallback(() => {
    if (props.initialDetachment) {
      startTransition(() => router.push(pathname, { scroll: false }))
      return
    }
    writeShallow((p) => { for (const k of ['q', 'module', 'track', 'sort']) p.delete(k) }, { push: true })
  }, [props.initialDetachment, router, pathname, writeShallow])

  // ── Filter pipeline (all in-memory) ───────────────────────────────────────
  // Order matters and mirrors the old loader exactly: q → track → (counts
  // snapshot) → module. Chip counts and track stats are computed BEFORE the
  // filter they drive narrows the set, so selecting one never zeroes out its
  // siblings.
  const qFiltered = useMemo(() => {
    const needle = q.trim().toLowerCase()
    if (!needle) return props.rows
    return props.rows.filter((r) =>
      r.fullName.toLowerCase().includes(needle) || (r.guardCode ?? '').toLowerCase().includes(needle))
  }, [props.rows, q])

  const trackScoped = useMemo(
    () => (trackId ? qFiltered.filter((r) => r.curriculumId === trackId) : qFiltered),
    [qFiltered, trackId],
  )

  const filteredRows = useMemo(
    () => (moduleId
      ? trackScoped.filter((r) => r.moduleProgress.some((e) => e.moduleId === moduleId && !e.complete))
      : trackScoped),
    [trackScoped, moduleId],
  )

  // Every distinct track on screen — from modules first (display order), then
  // any curriculum present only in rows (a track with no required modules can
  // still be track-filtered even though it has no module chips).
  const tracks = useMemo(() => {
    const m = new Map<string, string>()
    for (const mod of props.modules) if (!m.has(mod.curriculumId)) m.set(mod.curriculumId, mod.curriculumName)
    for (const r of props.rows) if (!m.has(r.curriculumId)) m.set(r.curriculumId, r.curriculumName)
    return [...m].map(([id, name]) => ({ id, name }))
  }, [props.modules, props.rows])

  // Per-track pending / completion over the q-scoped set (pre-track-filter,
  // same stability rule as the module chip counts).
  const trackStats = useMemo(() => {
    const stats: Record<string, TrackStat> = {}
    for (const t of tracks) stats[t.id] = { pending: 0, total: 0, pct: 0 }
    for (const r of qFiltered) {
      const s = stats[r.curriculumId]
      if (!s) continue
      s.total += 1
      if (r.state !== 'complete') s.pending += 1
    }
    for (const t of tracks) {
      const s = stats[t.id]
      s.pct = s.total === 0 ? 0 : Math.round(((s.total - s.pending) / s.total) * 100)
    }
    return stats
  }, [tracks, qFiltered])

  // With a track active the module chip rows narrow to that curriculum — the
  // track chips themselves stay complete (allTracks) so switching is direct.
  const visibleModules = useMemo(
    () => (trackId ? props.modules.filter((m) => m.curriculumId === trackId) : props.modules),
    [props.modules, trackId],
  )

  const modulePendingCounts = useMemo(
    () => buildModulePendingCounts(trackScoped, visibleModules),
    [trackScoped, visibleModules],
  )

  // Metrics reflect every active filter (including module + track chips),
  // matching the Refreshers lens where the KPI strip tracks the filtered view.
  const metrics = useMemo(
    () => buildTrainingDashboardMetrics(
      filteredRows.map((r) => ({ employeeId: r.employeeId, state: r.state, enrollmentStatus: r.enrollmentStatus, completedAt: r.completedAt, overallPct: r.overallPct })),
      now,
      audience,
    ),
    [filteredRows, now, audience],
  )

  const decoratedMetrics = useMemo(
    () => metrics.map((m) => ({ ...m, icon: m.icon ?? METRIC_ICONS[m.label] })),
    [metrics],
  )

  // Build a section-page href, preserving q / det / module / track / sort / row.
  const hrefFor = useCallback(
    (key: string, n: number) => {
      const next = new URLSearchParams(sp.toString())
      if (n <= 1) next.delete(key)
      else next.set(key, String(n))
      const qs = next.toString()
      return qs ? `${pathname}?${qs}` : pathname
    },
    [pathname, sp],
  )

  // ── Sorting ──────────────────────────────────────────────────────────────
  // Applied in-memory over the FULL filtered row set before sectioning + paging.
  const sortedRows = useMemo(() => sortTrainingRows(filteredRows, sort), [filteredRows, sort?.key, sort?.dir]) // eslint-disable-line react-hooks/exhaustive-deps

  const isAdminSurface = Boolean(props.isAdminSurface)
  // Nudges chase a guard through their supervisors. Office records have no
  // detachment, so there is nobody to chase — hide every nudge affordance rather
  // than offer a button that always errors.
  // …and a view-only admin cannot nudge at all (server gate: edit axis), so the
  // per-row Nudge, the bulk Select toggle and the chip "Nudge all" all key off this.
  const canNudge = isAdminSurface && props.audience !== 'office' && Boolean(props.canEdit)

  const onNudge = useCallback(async (employeeId: string) => {
    setNudged((s) => ({ ...s, [employeeId]: 'sending' }))
    const r = await nudgeTrainingSupervisor(employeeId)
    setNudged((s) => ({ ...s, [employeeId]: r.ok ? 'done' : 'error' }))
  }, [])

  const actionsColumn = useMemo<import('@/components/admin/queue-page/types').ColumnDef<TrainingDashboardRow>>(
    () => ({
      id: 'actions',
      label: '',
      nonHideable: true,
      render: (r: TrainingDashboardRow) => {
        // Hand a finished guard their certificate without leaving the roster.
        // Admin surface only — the PDF route is admin-gated (guards and
        // supervisors get a 404), so showing it on the supervisors' portal
        // would be a button that can only fail.
        //
        // Gate on the ENROLLMENT, not requiredComplete: loadCurriculumCertificate
        // requires status='complete' AND a non-null completed_at, and the two can
        // disagree — every required module can be done while the enrollment row
        // has not flipped yet (4 of 220 complete rows in prod today). Keying off
        // requiredComplete would render a button that 404s for those guards.
        const canPrint =
          isAdminSurface && r.enrollmentStatus === 'complete' && Boolean(r.completedAt)
        // A guard can be complete AND have an overdue refresher, so Print sits
        // alongside Nudge rather than instead of it.
        const showNudge = canNudge && (r.state === 'overdue' || r.state === 'due_soon')
        if (!canPrint && !showNudge) return null   // keep the empty-cell shape the shell had
        return (
        <span className="inline-flex items-center gap-1.5">
        {canPrint && (
          <CertificateLink
            scope="curriculum"
            id={r.curriculumId}
            previewAs={r.employeeId}
            subjectName={`${r.fullName} — ${r.curriculumName}`}
            label="Print"
          />
        )}
        {showNudge && (
          <button
            type="button"
            disabled={
              nudged[r.employeeId] === 'sending' || nudged[r.employeeId] === 'done'
            }
            onClick={() => onNudge(r.employeeId)}
            title={
              nudged[r.employeeId] === 'error'
                ? 'Nudge failed to send — click to retry'
                : undefined
            }
            className={cn(
              nudged[r.employeeId] === 'error'
                ? 'inline-flex items-center gap-1 rounded-md border border-red-300 bg-red-50 px-2 py-1 text-xs font-medium text-red-700 hover:bg-red-100'
                : nudged[r.employeeId] === 'done'
                  ? 'inline-flex items-center gap-1 rounded-md border border-emerald-300 bg-emerald-50 px-2 py-1 text-xs font-medium text-emerald-700 disabled:opacity-100'
                  : 'inline-flex items-center gap-1 rounded-md border border-amber-300 bg-amber-50 px-2 py-1 text-xs font-medium text-amber-800 hover:bg-amber-100 disabled:opacity-60',
              TAP_MD
            )}
          >
            {nudged[r.employeeId] === 'done' ? (
              <Check className="h-3.5 w-3.5" />
            ) : (
              <Bell className="h-3.5 w-3.5" />
            )}
            {nudged[r.employeeId] === 'done'
              ? 'Nudged'
              : nudged[r.employeeId] === 'sending'
                ? '…'
                : nudged[r.employeeId] === 'error'
                  ? 'Retry'
                  : 'Nudge'}
          </button>
        )}
        </span>
        )
      },
    }),
    [nudged, onNudge, isAdminSurface, canNudge],
  )

  const bulkActions = useMemo(
    () =>
      canNudge
        ? {
            enabled: true,
            actions: [
              {
                label: 'Nudge supervisors',
                tone: 'warning' as const,
                onBulk: async (selection: BulkSelection) => {
                  // Row ids are composite `${employeeId}:${curriculumId}` (a guard
                  // can be enrolled in multiple curricula → multiple rows). Collapse
                  // to unique employees so a guard picked via several rows gets a
                  // single supervisor nudge, not one per enrollment.
                  const rowIds = bulkSelectionIds(selection) ?? []
                  const ids = [...new Set(rowIds.map((id) => id.split(':')[0]))]
                  const results = await Promise.all(
                    ids.map((id) => nudgeTrainingSupervisor(id)),
                  )
                  // Surface partial failures via the shell's BulkResultDialog
                  // (skipped) + the applied count — `message` is not a BulkResult field.
                  const skipped = results
                    .map((r, i) => (!r.ok ? { id: ids[i], reason: r.error } : null))
                    .filter((x): x is { id: string; reason: string } => x !== null)
                  return { ok: true as const, applied: ids.length - skipped.length, skipped }
                },
              },
            ],
          }
        : undefined,
    [canNudge],
  )

  // "Nudge all N" on the active module OR track chip. Covers the guards
  // currently matching EVERY filter (module + track + q + detachment) — i.e.
  // exactly the rows on screen — collapsed to unique employees, since a guard
  // enrolled in two curricula appears as two rows but has one supervisor to
  // chase. Admin-surface only, matching the bulk-select nudge action's gating.
  // Track-only nudges send the generic onboarding content (no module title).
  const chipBulkNudge = useMemo(() => {
    if (!canNudge || (!moduleId && !trackId)) return undefined
    // A track-level nudge should chase only guards who still owe something —
    // filteredRows already excludes complete rows when a module is active, but
    // a bare track filter keeps them, so drop them here.
    const pendingRows = moduleId ? filteredRows : filteredRows.filter((r) => r.state !== 'complete')
    const employeeIds = [...new Set(pendingRows.map((r) => r.employeeId))]
    const moduleTitle = moduleId
      ? (props.modules.find((m) => m.id === moduleId)?.title ?? null)
      : null
    return {
      guardCount: employeeIds.length,
      run: () => bulkNudgeTrainingSupervisors(employeeIds, { kind: 'onboarding' as const, moduleTitle }),
    }
  }, [canNudge, moduleId, trackId, filteredRows, props.modules])

  // Removable filter chips for the result-summary line, each clearing its
  // filter in place: shallow (instant) for q / track / module, a transition-
  // wrapped navigation for the detachment (server-applied). The hrefs remain
  // as fallbacks so a middle-click / open-in-new-tab still works.
  const activeFilters = useMemo(() => {
    const chips: { key: string; label: string; clearHref: string; onClear?: () => void }[] = []
    const hrefWithout = (...keys: string[]) => {
      const next = new URLSearchParams(sp.toString())
      for (const k of keys) next.delete(k)
      for (const t of TRAINING_STATE_TAXONOMY) next.delete(PAGE_PARAM[t.id] ?? `${t.id}_page`)
      const qs = next.toString()
      return qs ? `${pathname}?${qs}` : pathname
    }
    if (q) chips.push({ key: 'q', label: `“${q}”`, clearHref: hrefWithout('q'), onClear: () => setQ('') })
    if (props.initialDetachment) {
      // The detachment's NAME isn't a prop, but every row in a det-filtered set
      // carries it — read it off the first row; fall back to the generic label
      // when the filter combination leaves no rows to read it from.
      chips.push({
        key: 'det',
        label: props.rows.find((r) => r.detachmentId === props.initialDetachment)?.detachmentName ?? 'Detachment',
        clearHref: hrefWithout('det'),
        onClear: () => pushDetachment(null),
      })
    }
    if (trackId) {
      chips.push({
        key: 'track',
        label: `Track: ${tracks.find((t) => t.id === trackId)?.name ?? 'Track'}`,
        clearHref: hrefWithout('track', 'module'),
        onClear: () => setTrack(null),
      })
    }
    if (moduleId) {
      const m = props.modules.find((x) => x.id === moduleId)
      chips.push({
        key: 'module',
        label: m ? `Pending: ${m.title}` : 'Pending module',
        clearHref: hrefWithout('module'),
        onClear: () => setModule(null),
      })
    }
    return chips
  }, [sp, pathname, q, props.initialDetachment, trackId, moduleId, props.modules, props.rows, tracks, setQ, setTrack, setModule, pushDetachment])

  const clearAllHref = useMemo(() => {
    const next = new URLSearchParams(sp.toString())
    for (const k of ['q', 'det', 'module', 'track']) next.delete(k)
    for (const t of TRAINING_STATE_TAXONOMY) next.delete(PAGE_PARAM[t.id] ?? `${t.id}_page`)
    const qs = next.toString()
    return qs ? `${pathname}?${qs}` : pathname
  }, [sp, pathname])

  // Track dropdown for the filter bar — a more discoverable twin of the track
  // chips (same URL param, same instant toggle), sitting beside the detachment
  // picker. Hidden when there's only one track: no choice, no control.
  const trackSelect = useMemo(() => {
    if (tracks.length < 2) return null
    return (
      <select
        value={trackId ?? ''}
        onChange={(e) => setTrack(e.currentTarget.value || null)}
        aria-label="Filter by track"
        className={cn('rounded border border-gray-300 bg-white px-2 text-base md:text-sm text-gray-700', TAP_SELECT_MD, 'md:h-10')}
      >
        <option value="">All tracks</option>
        {tracks.map((t) => (
          <option key={t.id} value={t.id}>
            {t.name}{trackStats[t.id] ? ` (${trackStats[t.id].pending} pending)` : ''}
          </option>
        ))}
      </select>
    )
  }, [tracks, trackId, trackStats, setTrack])

  const config = useMemo(
    () =>
      buildTrainingDashboardConfig({
        title: props.audience === 'office' ? 'Office staff training' : undefined,
        subtitle: props.audience === 'office'
          ? 'Admins and managers — enrolled in every track'
          : props.isAdminSurface ? 'All onboarding guards' : 'Your guards',
        audience: props.audience,
        canLinkAdmin: props.canLinkAdmin ?? props.isAdminSurface,
        // Same server render instant used for the SSR/hydration-safe metric
        // recomputation elsewhere in this component (see `nowIso` doc on Props)
        // — the Tenure column must not read Date.now() during render either.
        nowMs: new Date(props.nowIso).getTime(),
        metrics: { metrics: decoratedMetrics },
        actionsColumn,
        bulkActions,
        filterExtraSlots: trackSelect,
        resultSummary: {
          sectionTotals: TRAINING_STATE_TAXONOMY.map(
            (t) => sortedRows.filter((r) => r.state === t.id).length,
          ),
          activeFilters,
          clearAllHref,
          onClearAll: clearAllFilters,
          noun: 'enrollment',
        },
        // Module + track chips sit between the KPI strip and the sections.
        preSectionsSlot: (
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
        ),
        // Row-expand: which modules, not just how many.
        expandedContent: (row: TrainingDashboardRow) => <TrainingModuleChecklist row={row} />,
        headerAction: (
          <div className="flex items-center gap-2">
            {props.bulkInviteSlot}
            {/* Bulk-select entry point — only where the bulk bar has an action to
                offer (canNudge: admin surface, guards audience). Without it (and
                `bulkMode` on the shell) the bulk "Nudge supervisors" is unreachable. */}
            {canNudge && (
              <BulkSelectToggle
                bulkMode={bulkMode}
                onBulkModeChange={setBulkMode}
              />
            )}
            {props.isAdminSurface && (
              <ListExportMenu<TrainingCsvRow>
                label={props.audience === 'office' ? 'Office staff training' : 'Onboarding & Training'}
                csv={{
                  // Server-computed (props.nowIso) — a Date.now()/new Date()
                  // read here risks React hydration #418 (this file is
                  // 'use client', and this filename is a real DOM attribute).
                  filename: `${props.audience === 'office' ? 'training-office-staff' : 'training-dashboard'}-${phtDateOf(props.nowIso)}.csv`,
                  columns: [...TRAINING_CSV_BASE_COLUMNS, ...moduleCsvColumns(visibleModules)],
                  fetchRows: async () => {
                    // Live filters merged at download time — the CSV always
                    // matches what's on screen, including shallow-set filters.
                    const rows = await exportTrainingDashboardRows({
                      ...props.exportParams, q, moduleId, trackId,
                    })
                    return rows as unknown as TrainingCsvRow[]
                  },
                }}
              />
            )}
          </div>
        ),
      }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [decoratedMetrics, props.isAdminSurface, props.canLinkAdmin, props.audience, props.bulkInviteSlot, props.exportParams, props.nowIso, actionsColumn, bulkActions, canNudge, bulkMode,
     visibleModules, modulePendingCounts, moduleId, trackId, tracks, trackStats, setModule, setTrack, trackSelect,
     activeFilters, clearAllHref, clearAllFilters, sortedRows, pending, chipBulkNudge, q],
  )

  const sections = useMemo(
    () =>
      TRAINING_STATE_TAXONOMY.map((t) => {
        // Sort FIRST (sortedRows), then split, then slice — slicing before the
        // sort would make page 2 a window onto the unsorted array.
        const all = sortedRows.filter((r) => r.state === t.id)
        const pageKey = PAGE_PARAM[t.id] ?? `${t.id}_page`
        const page = Math.max(1, parseInt(sp.get(pageKey) ?? '1', 10) || 1)
        const start = (page - 1) * PER_PAGE
        return {
          taxonomy: t,
          rows: all.slice(start, start + PER_PAGE),
          totalRows: all.length,
          page,
          perPage: PER_PAGE,
          prevHref: page > 1 ? hrefFor(pageKey, page - 1) : null,
          nextHref: page * PER_PAGE < all.length ? hrefFor(pageKey, page + 1) : null,
        }
      }),
    [sortedRows, sp, hrefFor],
  )

  // No required module published yet → the view marks every enrollee vacuously
  // complete, so render an honest empty-state instead of a misleading roster.
  // (Hooks above all run unconditionally — this gate sits after them.)
  if (props.noRequiredCurriculum) {
    return (
      <TrainingEmptyState
        isAdminSurface={props.isAdminSurface}
        enrolledCount={props.rows.length}
      />
    )
  }

  return (
    <>
      {props.coverageSlot}
      {/* The overlay keys off the detachment transition — the only remaining
          server round-trip. Everything shallow (search / chips / sort / paging)
          resolves in-frame and never shows it. */}
      <div className="relative" aria-busy={pending || undefined}>
        {pending && (
          <div className="absolute inset-0 z-20 flex items-start justify-center rounded-lg bg-white/60 pt-32">
            <span className="inline-flex items-center gap-2 rounded-full border border-gray-200 bg-white px-4 py-2 text-sm font-medium text-gray-700 shadow-sm" role="status">
              <Loader2 className="h-4 w-4 animate-spin text-indigo-600" />
              Loading detachment…
            </span>
          </div>
        )}
        <QueuePageShell
          config={config}
          sections={sections}
          getRowId={(r) => `${r.employeeId}:${r.curriculumId}`}
          getRowKind={(r) => r.state}
          searchValue={q}
          activePillId={null}
          detachmentId={props.initialDetachment}
          onSearchCommit={setQ}
          onPillCommit={() => {}}
          onDetachmentCommit={pushDetachment}
          onPerPageCommit={() => {}}
          onPageNavigate={onPageNavigate}
          clearFiltersHref={clearAllHref}
          onClearFilters={clearAllFilters}
          sort={sort}
          onSortCommit={onSortCommit}
          renderStatus={(r) => <StatePill state={r.state} />}
          bulkMode={canNudge && bulkMode}
        />
      </div>
    </>
  )
}
