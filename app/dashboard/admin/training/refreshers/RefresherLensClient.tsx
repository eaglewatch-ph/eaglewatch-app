'use client'
// app/dashboard/admin/training/refreshers/RefresherLensClient.tsx
// Client wrapper for the HR "Refreshers" lens queue-page shell. Owns URL param
// writes + the CSV export menu. Config (with JSX render fns) is built HERE so it
// never crosses the RSC boundary — the page passes plain data only.
//
// Filtering is INSTANT: search / track / client / overdue-age / sort / section
// paging are applied in memory over `props.rows` and written to the URL with the
// native History API, which Next 15 syncs into useSearchParams WITHOUT a
// navigation. Only the detachment picker still round-trips, because `det` is the
// one filter applied in SQL by loadRefresherDueRows.
import { useCallback, useMemo, useState, useTransition } from 'react'
import { useRouter, useSearchParams, usePathname } from 'next/navigation'
import Link from 'next/link'
import { Bell, Check, Loader2 } from 'lucide-react'
import QueuePageShell from '@/components/admin/queue-page/QueuePageShell'
import { CertificateLink } from '@/components/training/CertificateLink'
import { ListExportMenu } from '@/components/dashboard/ListExportMenu'
import { parseSort } from '@/lib/queue-page/sort'
import { sortRefresherRows } from '@/lib/training/refresher-sort'
import type { ColumnDef } from '@/lib/dashboard/csv-export'
import type { ColumnDef as QueueColumnDef } from '@/components/admin/queue-page/types'
import type { RefresherDueRow } from '@/lib/training/recert-admin'
import type { TrainingAudience } from '@/lib/training/dashboard-state'
import { nudgeTrainingSupervisor, bulkNudgeTrainingSupervisors } from '../dashboard/nudge-actions'
import BulkNudgeButton from '../BulkNudgeButton'
import {
  buildRefresherLensConfig, buildRefresherMetrics, REFRESHER_STATE_TAXONOMY, StatePill,
  daysOverdue, overdueAgeColumn,
} from './refresher-lens-config'
import { exportRefresherRows } from './refresher-export-actions'
import { cn } from '@/lib/utils'
import { TAP_MD, TAP_SELECT_MD } from '@/lib/ui/tap-target'

// ---------------------------------------------------------------------------
// Overdue-age bucket filter — mirrors recert-analytics.ts AgingBuckets exactly:
//   d0_30 ≤ 30 days / d31_60 31-60 / d61_90 61-90 / d90_plus > 90
// Selecting a bucket implies overdue-only (non-overdue rows are excluded).
// ---------------------------------------------------------------------------
type AgeBucket = '0_30' | '31_60' | '61_90' | '90_plus'

/** Chip labels for the overdue-age buckets — mirrors the <select> option text. */
const AGE_LABEL: Record<string, string> = {
  '0_30': '0–30 days',
  '31_60': '31–60 days',
  '61_90': '61–90 days',
  '90_plus': '90+ days',
}

/** Apply the track + client + age bucket filters to a row set.
 *  Used for both the in-memory sections split AND the post-filter of CSV export
 *  rows, so the downloaded file always mirrors the on-screen view.
 *  Boundary semantics match recert-analytics.ts buildRecertAnalytics exactly. */
function applyRefresherFilters(
  rows: RefresherDueRow[],
  trackId: string | null,
  clientId: string | null,
  ageBucket: AgeBucket | null,
  today: string,
): RefresherDueRow[] {
  let result = rows
  if (trackId) result = result.filter((r) => r.curriculumId === trackId)
  if (clientId) result = result.filter((r) => r.clientId === clientId)
  if (ageBucket) {
    result = result.filter((r) => {
      if (r.recertState !== 'overdue') return false
      const days = daysOverdue(r.dueAt, today)
      if (days === null) return false
      // Boundaries mirror recert-analytics.ts AgingBuckets: ≤30 / 31–60 / 61–90 / >90
      if (ageBucket === '0_30') return days <= 30
      if (ageBucket === '31_60') return days >= 31 && days <= 60
      if (ageBucket === '61_90') return days >= 61 && days <= 90
      return days > 90 // '90_plus'
    })
  }
  return result
}

/** Name/code search, applied client-side. Matches the substring semantics
 *  loadRefresherDueRows used when `q` was still a server param. */
function applyRefresherSearch(rows: RefresherDueRow[], q: string): RefresherDueRow[] {
  const needle = q.trim().toLowerCase()
  if (!needle) return rows
  return rows.filter((r) =>
    r.fullName.toLowerCase().includes(needle) || (r.guardCode ?? '').toLowerCase().includes(needle))
}

const PER_PAGE = 25

// Per-section page params — each section paginates independently via the URL
// (mirrors the GuardMovementClient pattern so all rows stay reachable; rows are
// already in memory, so the slice is client-side).
const PAGE_PARAM: Record<string, string> = {
  overdue: 'overdue_page',
  due_soon: 'due_soon_page',
  up_to_date: 'up_to_date_page',
}

// Filter params cleared by "Clear filters". `sort` is deliberately NOT in this
// list — a column ordering is not a filter, and resetting it would silently
// undo the user's chosen reading order.
const FILTER_PARAMS = ['q', 'det', 'track', 'client', 'age'] as const

// Flat CSV columns — plain string field keys (RSC-safe; csv-export coerces undefined → '').
const REFRESHER_CSV_COLUMNS: ColumnDef<RefresherDueRow>[] = [
  { label: 'Guard',         field: 'fullName' },
  { label: 'Guard code',    field: 'guardCode' },
  { label: 'Module',        field: 'moduleTitle' },
  { label: 'Detachment',    field: 'detachmentName' },
  { label: 'Client',        field: 'clientName' },   // after Detachment — mirrors table column order
  { label: 'Last certified', field: 'completedAt' },
  { label: 'Next due',      field: 'dueAt' },
  { label: 'State',         field: 'recertState' },
  { label: 'Enforcement',   field: 'enforcement' },
]

type Props = {
  rows: RefresherDueRow[]
  initialDetachment: string | null
  exportParams: { detachmentId: string | null; audience: TrainingAudience }
  /** Server-provided PHT date (YYYY-MM-DD) — stable across SSR + hydration.
   *  Used for daysOverdue computation so the Overdue-age column and the age
   *  bucket filter both agree with the Analytics tab's aging chart. */
  today: string
}

export default function RefresherLensClient(props: Props) {
  const router = useRouter()
  const pathname = usePathname()
  const sp = useSearchParams()
  // Pending state for the ONLY remaining server round-trip: the detachment
  // filter. Drives the full-table overlay below — a det change re-runs the
  // whole loader fan-out and must read as "working", not "frozen".
  const [pending, startTransition] = useTransition()
  const [nudged, setNudged] = useState<Record<string, 'sending' | 'done' | 'error'>>({})

  // ── URL-backed filter state (client-applied) ──────────────────────────────
  // useSearchParams is the single source of truth; Next keeps it in sync with
  // native history.pushState/replaceState writes, so these update in the same
  // frame as a dropdown change with no navigation. On the SSR pass of this
  // dynamic page it reads the request URL, so a deep link renders pre-filtered.
  const q = sp.get('q') ?? ''
  const trackId = sp.get('track')
  const clientParam = sp.get('client')
  const ageParam = sp.get('age') as AgeBucket | null
  const sort = parseSort(sp.get('sort'))

  // Shallow URL writer. Reads window.location.search (not the hook) so two
  // writes in one frame can't clobber each other — pushState is synchronous,
  // so the second write always sees the first. Event-handler only (no window
  // during render). Any filter change invalidates every section's page cursor
  // — page 3 of the old filtering is meaningless in the new one.
  const writeShallow = useCallback(
    (mutate: (p: URLSearchParams) => void, opts?: { push?: boolean }) => {
      const next = new URLSearchParams(window.location.search)
      mutate(next)
      for (const t of REFRESHER_STATE_TAXONOMY) next.delete(PAGE_PARAM[t.id] ?? `${t.id}_page`)
      const qs = next.toString()
      const href = qs ? `${pathname}?${qs}` : pathname
      if (opts?.push) window.history.pushState(null, '', href)
      else window.history.replaceState(null, '', href)
    },
    [pathname],
  )

  // replaceState for the search box (one history entry per keystroke burst would
  // make Back unusable); pushState for the discrete dropdown toggles.
  const setQ = useCallback((v: string) => {
    writeShallow((p) => { if (v) p.set('q', v); else p.delete('q') })
  }, [writeShallow])

  const setTrack = useCallback((id: string | null) => {
    writeShallow((p) => { if (id) p.set('track', id); else p.delete('track') }, { push: true })
  }, [writeShallow])

  const setClient = useCallback((id: string | null) => {
    writeShallow((p) => { if (id) p.set('client', id); else p.delete('client') }, { push: true })
  }, [writeShallow])

  const setAge = useCallback((bucket: string | null) => {
    writeShallow((p) => { if (bucket) p.set('age', bucket); else p.delete('age') }, { push: true })
  }, [writeShallow])

  const onSortCommit = useCallback(
    (key: string | null, dir: 'asc' | 'desc' | null) => {
      writeShallow((p) => { if (!key || !dir) p.delete('sort'); else p.set('sort', `${key}:${dir}`) })
    },
    [writeShallow],
  )

  // Applying a saved view: every param a view can carry EXCEPT `det` is
  // client-applied here, so a view whose detachment matches the current one is
  // pure in-memory re-filtering — adopt it shallowly and it lands in-frame.
  // A view that changes (or clears) `det` must go through the router, because
  // only the server query knows those rows. Reading window.location.search
  // rather than the hook keeps this correct if a filter was written in the
  // same frame.
  const onSavedViewApply = useCallback((href: string) => {
    const nextDet = new URLSearchParams(href.split('?')[1] ?? '').get('det')
    const currentDet = new URLSearchParams(window.location.search).get('det')
    if (nextDet !== currentDet) return false // let SavedViews router.push it
    window.history.pushState(null, '', href)
    return true
  }, [])

  // Section prev/next — the shell hands back the href we built in hrefFor;
  // adopting it shallowly turns paging into an in-memory slice. pushState so
  // the back button walks pages, like the router.push it replaces.
  const onPageNavigate = useCallback((href: string) => {
    window.history.pushState(null, '', href)
  }, [])

  // The detachment filter is the one real navigation left: it narrows the
  // server query itself (loadRefresherDueRows filters on employees.detachment_id).
  // Built from window.location.search so the shallow params it must carry are
  // never stale.
  const pushDetachment = useCallback(
    (id: string | null) => {
      const next = new URLSearchParams(window.location.search)
      if (id) next.set('det', id)
      else next.delete('det')
      for (const t of REFRESHER_STATE_TAXONOMY) next.delete(PAGE_PARAM[t.id] ?? `${t.id}_page`)
      const qs = next.toString()
      startTransition(() => router.push(qs ? `${pathname}?${qs}` : pathname, { scroll: false }))
    },
    [router, pathname],
  )

  // Clear-everything: shallow when possible; a real navigation only when the
  // detachment filter (server-applied) is among what's being cleared.
  const clearAllFilters = useCallback(() => {
    if (props.initialDetachment) {
      const next = new URLSearchParams(window.location.search)
      for (const k of FILTER_PARAMS) next.delete(k)
      for (const t of REFRESHER_STATE_TAXONOMY) next.delete(PAGE_PARAM[t.id] ?? `${t.id}_page`)
      const qs = next.toString()
      startTransition(() => router.push(qs ? `${pathname}?${qs}` : pathname, { scroll: false }))
      return
    }
    writeShallow((p) => { for (const k of FILTER_PARAMS) p.delete(k) }, { push: true })
  }, [props.initialDetachment, router, pathname, writeShallow])

  // ── Filter pipeline (all in-memory) ───────────────────────────────────────
  // Order mirrors what the loader used to do: q first (it was the server-side
  // filter), then the client-applied track / client / age narrowing.
  const qFiltered = useMemo(() => applyRefresherSearch(props.rows, q), [props.rows, q])

  // Distinct track + client options derived from the q-scoped set BEFORE the
  // filter they drive narrows it, so selecting one never empties its own
  // dropdown or zeroes out its siblings' counts.
  const tracks = useMemo(() => {
    const seen = new Map<string, string>() // curriculumId → curriculumName
    for (const r of props.rows) {
      if (r.curriculumId && !seen.has(r.curriculumId)) seen.set(r.curriculumId, r.curriculumName ?? 'Untitled track')
    }
    return Array.from(seen.entries())
      .map(([id, name]) => ({ id, name }))
      .sort((a, b) => a.name.localeCompare(b.name))
  }, [props.rows])

  /** Overdue count per track over the q-scoped set — the number that decides
   *  whether a track is worth opening, shown inline in the dropdown. */
  const trackOverdue = useMemo(() => {
    const counts: Record<string, number> = {}
    for (const r of qFiltered) {
      if (r.recertState === 'overdue') counts[r.curriculumId] = (counts[r.curriculumId] ?? 0) + 1
    }
    return counts
  }, [qFiltered])

  const clientOptions = useMemo(() => {
    const seen = new Map<string, string>() // clientId → clientName
    for (const r of props.rows) {
      if (r.clientId && r.clientName && !seen.has(r.clientId)) {
        seen.set(r.clientId, r.clientName)
      }
    }
    return Array.from(seen.entries())
      .map(([id, name]) => ({ id, name }))
      .sort((a, b) => a.name.localeCompare(b.name))
  }, [props.rows])

  // Apply track + client + age filters before the sections split AND before
  // buildRefresherMetrics, so the KPI strip + all three sections reflect the
  // filtered view. No refetch — rows are already in memory.
  const filteredRows = useMemo(
    () => applyRefresherFilters(qFiltered, trackId, clientParam, ageParam, props.today),
    [qFiltered, trackId, clientParam, ageParam, props.today],
  )

  // Sort over the FULL filtered set, before the per-section split and slice —
  // slicing first would make page 2 a window onto the unsorted array.
  const sortedRows = useMemo(() => sortRefresherRows(filteredRows, sort), [filteredRows, sort])

  // ── "Nudge all overdue" ───────────────────────────────────────────────────
  // Mirrors the Onboarding dashboard's chip-scoped bulk nudge: the covered set
  // is every OVERDUE guard in the CURRENT filtered view, so the button always
  // means "the overdue guards I can see". Distinct by employeeId — a guard with
  // three overdue modules is one guard to nudge, not three.
  //
  // Grouping into one message per detachment happens server-side in
  // bulkNudgeTrainingSupervisors; see its docblock for why looping the
  // single-guard action would both spam supervisors and burn the rate limit.
  const overdueNudge = useMemo(() => {
    const overdue = filteredRows.filter((r) => r.recertState === 'overdue')
    const employeeIds = [...new Set(overdue.map((r) => r.employeeId))]
    // Name the module only when the view is down to a single one — otherwise
    // the notification would claim a specificity the guard list doesn't have.
    const titles = new Set(overdue.map((r) => r.moduleTitle))
    const moduleTitle = titles.size === 1 ? [...titles][0] : null
    return { employeeIds, moduleTitle }
  }, [filteredRows])

  // Overdue-age column — built with the server-provided `today` so the render
  // fn is hydration-stable (avoids React error #418 from a Date.now() read).
  const agingColumn = useMemo<QueueColumnDef<RefresherDueRow>>(
    () => overdueAgeColumn(props.today) as QueueColumnDef<RefresherDueRow>,
    [props.today],
  )

  const onNudge = useCallback(async (employeeId: string) => {
    setNudged((s) => ({ ...s, [employeeId]: 'sending' }))
    const r = await nudgeTrainingSupervisor(employeeId, { kind: 'refresher' })
    setNudged((s) => ({ ...s, [employeeId]: r.ok ? 'done' : 'error' }))
  }, [])

  // Per-row "Nudge supervisor" button — gated to the rows that need follow-up
  // (overdue / due_soon). Mirrors the onboarding TrainingDashboardClient.
  const actionsColumn = useMemo<QueueColumnDef<RefresherDueRow>>(
    () => ({
      id: 'actions',
      label: '',
      nonHideable: true,
      render: (r: RefresherDueRow) => (
        <div className="flex items-center justify-end gap-1.5">
          <CertificateLink scope="module" id={r.moduleId} previewAs={r.employeeId} subjectName={r.moduleTitle} />
          {(r.recertState === 'overdue' || r.recertState === 'due_soon') && (
            <button
              type="button"
              disabled={nudged[r.employeeId] === 'sending' || nudged[r.employeeId] === 'done'}
              onClick={() => onNudge(r.employeeId)}
              title={nudged[r.employeeId] === 'error' ? 'Nudge failed to send — click to retry' : undefined}
              className={cn(
                nudged[r.employeeId] === 'error'
                  ? 'inline-flex items-center gap-1 rounded-md border border-red-300 bg-red-50 px-2 py-1 text-xs font-medium text-red-700 hover:bg-red-100'
                  : nudged[r.employeeId] === 'done'
                    ? 'inline-flex items-center gap-1 rounded-md border border-emerald-300 bg-emerald-50 px-2 py-1 text-xs font-medium text-emerald-700 disabled:opacity-100'
                    : 'inline-flex items-center gap-1 rounded-md border border-amber-300 bg-amber-50 px-2 py-1 text-xs font-medium text-amber-800 hover:bg-amber-100 disabled:opacity-60',
                TAP_MD,
              )}
            >
              {nudged[r.employeeId] === 'done' ? <Check className="h-3.5 w-3.5" /> : <Bell className="h-3.5 w-3.5" />}
              {nudged[r.employeeId] === 'done'
                ? 'Nudged'
                : nudged[r.employeeId] === 'sending'
                  ? '…'
                  : nudged[r.employeeId] === 'error'
                    ? 'Retry'
                    : 'Nudge'}
            </button>
          )}
        </div>
      ),
    }),
    [nudged, onNudge],
  )

  // Build a section-page href, preserving the other params (search/detachment/etc.).
  const hrefFor = useCallback(
    (key: string, n: number) => {
      const next = new URLSearchParams(sp.toString())
      next.set(key, String(n))
      return `${pathname}?${next.toString()}`
    },
    [pathname, sp],
  )

  // Removable filter chips for the result-summary line, each clearing its
  // filter in place: shallow (instant) for q / track / client / age, a
  // transition-wrapped navigation for the detachment (server-applied). The
  // hrefs remain as fallbacks so a middle-click / open-in-new-tab still works.
  const activeFilters = useMemo(() => {
    const chips: { key: string; label: string; clearHref: string; onClear?: () => void }[] = []
    const hrefWithout = (...keys: string[]) => {
      const next = new URLSearchParams(sp.toString())
      for (const k of keys) next.delete(k)
      for (const t of REFRESHER_STATE_TAXONOMY) next.delete(PAGE_PARAM[t.id] ?? `${t.id}_page`)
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
        clearHref: hrefWithout('track'),
        onClear: () => setTrack(null),
      })
    }
    if (clientParam) {
      chips.push({
        key: 'client',
        label: clientOptions.find((c) => c.id === clientParam)?.name ?? 'Client',
        clearHref: hrefWithout('client'),
        onClear: () => setClient(null),
      })
    }
    if (ageParam) {
      chips.push({
        key: 'age',
        label: `Overdue ${AGE_LABEL[ageParam] ?? ageParam}`,
        clearHref: hrefWithout('age'),
        onClear: () => setAge(null),
      })
    }
    return chips
  }, [sp, pathname, q, props.initialDetachment, props.rows, trackId, tracks, clientParam, clientOptions,
      ageParam, setQ, setTrack, setClient, setAge, pushDetachment])

  const clearAllHref = useMemo(() => {
    const next = new URLSearchParams(sp.toString())
    for (const k of FILTER_PARAMS) next.delete(k)
    for (const t of REFRESHER_STATE_TAXONOMY) next.delete(PAGE_PARAM[t.id] ?? `${t.id}_page`)
    const qs = next.toString()
    return qs ? `${pathname}?${qs}` : pathname
  }, [sp, pathname])

  // Carry the active detachment (?det=) over to Expiring Files as its ?detachment=
  // param so site context survives the round-trip (PR6c). Pure href enrichment of
  // an already-existing link — no new data surface, so no extra RBAC gate here.
  const expiringFilesHref = props.initialDetachment
    ? `/dashboard/admin/deployment/expiring-files?detachment=${props.initialDetachment}`
    : '/dashboard/admin/deployment/expiring-files'

  const config = useMemo(
    () =>
      buildRefresherLensConfig({
        // Use filteredRows for metrics so the KPI strip reflects the active filters.
        metrics: { metrics: buildRefresherMetrics(filteredRows) },
        agingColumn,
        actionsColumn,
        resultSummary: {
          sectionTotals: REFRESHER_STATE_TAXONOMY.map(
            (t) => sortedRows.filter((r) => r.recertState === t.id).length,
          ),
          activeFilters,
          clearAllHref,
          onClearAll: clearAllFilters,
          noun: 'certification',
        },
        // Track + Client + Overdue-age filter selects injected into the filter bar.
        // Styling matches ExpiringFilesClient's Window <select> (h-9 variant).
        extraSlots: (
          <div className="flex flex-wrap items-center gap-3">
            {/* Track filter — hidden when there is only one track: no choice, no control. */}
            {tracks.length > 1 && (
              <div className="flex items-center gap-1.5">
                <label htmlFor="refresher-track-filter" className="text-xs font-medium text-gray-500 whitespace-nowrap">Track</label>
                <select
                  id="refresher-track-filter"
                  aria-label="Filter by track"
                  value={trackId ?? ''}
                  onChange={(e) => setTrack(e.currentTarget.value || null)}
                  className={cn('rounded-md border border-gray-300 bg-white px-2 text-base md:text-sm text-gray-900 focus:outline-none focus:ring-2 focus:ring-blue-400', TAP_SELECT_MD)}
                >
                  <option value="">All tracks</option>
                  {tracks.map((t) => (
                    <option key={t.id} value={t.id}>
                      {t.name}{trackOverdue[t.id] ? ` (${trackOverdue[t.id]} overdue)` : ''}
                    </option>
                  ))}
                </select>
              </div>
            )}
            {/* Client filter */}
            <div className="flex items-center gap-1.5">
              <label htmlFor="refresher-client-filter" className="text-xs font-medium text-gray-500 whitespace-nowrap">Client</label>
              <select
                id="refresher-client-filter"
                aria-label="Filter by client"
                value={clientParam ?? ''}
                onChange={(e) => setClient(e.currentTarget.value || null)}
                className={cn('rounded-md border border-gray-300 bg-white px-2 text-base md:text-sm text-gray-900 focus:outline-none focus:ring-2 focus:ring-blue-400', TAP_SELECT_MD)}
              >
                <option value="">All clients</option>
                {clientOptions.map((c) => (
                  <option key={c.id} value={c.id}>{c.name}</option>
                ))}
              </select>
            </div>
            {/* Overdue-age bucket filter (implies overdue-only when set) */}
            <div className="flex items-center gap-1.5">
              <label htmlFor="refresher-age-filter" className="text-xs font-medium text-gray-500 whitespace-nowrap">Overdue age</label>
              <select
                id="refresher-age-filter"
                aria-label="Filter by overdue age"
                value={ageParam ?? ''}
                onChange={(e) => setAge(e.currentTarget.value || null)}
                className={cn('rounded-md border border-gray-300 bg-white px-2 text-base md:text-sm text-gray-900 focus:outline-none focus:ring-2 focus:ring-blue-400', TAP_SELECT_MD)}
              >
                <option value="">All ages</option>
                <option value="0_30">0–30 days</option>
                <option value="31_60">31–60 days</option>
                <option value="61_90">61–90 days</option>
                <option value="90_plus">90+ days</option>
              </select>
            </div>
          </div>
        ),
        headerAction: (
          <div className="flex items-center gap-2">
            {overdueNudge.employeeIds.length > 0 && (
              <BulkNudgeButton
                guardCount={overdueNudge.employeeIds.length}
                scopeKey={`${overdueNudge.moduleTitle ?? ''}|${[...overdueNudge.employeeIds].sort().join(',')}`}
                label={`Nudge all overdue (${overdueNudge.employeeIds.length})`}
                title="Send one notification per detachment covering every overdue guard currently matching these filters"
                run={() => bulkNudgeTrainingSupervisors(overdueNudge.employeeIds, {
                  kind: 'refresher' as const,
                  moduleTitle: overdueNudge.moduleTitle,
                })}
              />
            )}
            <Link href={expiringFilesHref} className={cn('inline-flex items-center gap-1.5 rounded-md border px-3 py-1.5 text-sm font-medium text-slate-700 hover:bg-slate-50', TAP_MD)}>Expiring files →</Link>
            <ListExportMenu<RefresherDueRow>
              label="Training Refreshers"
              csv={{
                // Server-computed (props.today) — a Date.now()/new Date() read
                // here risks React hydration #418 (this file is 'use client',
                // and this filename is a real DOM attribute).
                filename: `training-refreshers-${props.today}.csv`,
                columns: REFRESHER_CSV_COLUMNS,
                fetchRows: async () => {
                  // Live filters merged at download time — the CSV always matches
                  // what's on screen. `q` goes to the server (the loader still
                  // applies it); track / client / age are post-filtered here,
                  // exactly as the on-screen pipeline does.
                  const rows = await exportRefresherRows({ ...props.exportParams, q }) as unknown as RefresherDueRow[]
                  const filtered = applyRefresherFilters(rows, trackId, clientParam, ageParam, props.today)
                  // …and finally the on-screen ORDER. Without this the file came
                  // back in loader order, so a user who sorted by "Next due" to
                  // decide who to chase first got a CSV in a different sequence
                  // than the table they were reading. Same pure helper the table
                  // uses, so the two can't drift.
                  return sortRefresherRows(filtered, sort)
                },
              }}
            />
          </div>
        ),
      }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [filteredRows, sortedRows, props.exportParams, agingColumn, actionsColumn, expiringFilesHref,
     tracks, trackOverdue, trackId, setTrack, clientOptions, clientParam, setClient, ageParam, setAge,
     activeFilters, clearAllHref, clearAllFilters, q, props.today, sort, overdueNudge],
  )

  const sections = useMemo(
    () =>
      REFRESHER_STATE_TAXONOMY.map((t) => {
        // Sort FIRST (sortedRows), then split, then slice — slicing before the
        // sort would make page 2 a window onto the unsorted array.
        const all = sortedRows.filter((r) => r.recertState === t.id)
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

  return (
    // The overlay keys off the detachment transition — the only remaining
    // server round-trip. Everything shallow (search / dropdowns / sort /
    // paging) resolves in-frame and never shows it.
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
        getRowId={(r) => r.completionId}
        getRowKind={(r) => r.recertState}
        searchValue={q}
        activePillId={null}
        detachmentId={props.initialDetachment}
        onSearchCommit={setQ}
        onPillCommit={() => {}}
        onDetachmentCommit={pushDetachment}
        onPerPageCommit={() => {}}
        onPageNavigate={onPageNavigate}
        onSavedViewApply={onSavedViewApply}
        clearFiltersHref={clearAllHref}
        onClearFilters={clearAllFilters}
        sort={sort}
        onSortCommit={onSortCommit}
        renderStatus={(r) => <StatePill state={r.recertState} />}
      />
    </div>
  )
}
