'use client'
// app/dashboard/admin/training/refreshers/RefresherLensClient.tsx
//
// The Refreshers list (modules that must be passed again): the page heading, the result line and filters, the tiles, then one section per state,
// each a ResponsiveTable with its pager.
//
// The server page ships the FULL det-scoped row set, so search / track / client / module / overdue age / sort / section pages are applied here in
// memory and written to the URL shallow (no server round trip). The detachment picker alone narrows the server query, so it navigates. Every write
// goes through useUrlParams, so a pick made while the detachment is still loading keeps both.

import { useCallback, useEffect, useMemo, useRef, useState, useTransition, type ReactNode } from 'react'
import { useSearchParams } from 'next/navigation'
import Link from 'next/link'
import { Loader2 } from 'lucide-react'
import PaginationFooter from '@/components/admin/queue-page/PaginationFooter'
import ResultSummary from '@/components/admin/queue-page/ResultSummary'
import SLAMetricStrip from '@/components/admin/queue-page/SLAMetricStrip'
import { FilterRow, SELECT_CLASS } from '@/components/admin/list/FilterRow'
import SectionPanel from '@/components/admin/list/SectionPanel'
import ResponsiveTable from '@/components/cards/responsive-table'
import MobileSort from '@/components/tables/MobileSortSelect'
import { ListExportMenu } from '@/components/dashboard/ListExportMenu'
import { BackToTop } from '@/components/ui/BackToTop'
import { Button, buttonVariants } from '@/components/ui/button'
import { EmptyState } from '@/components/ui/empty-state'
import { LoadFailedAlert } from '@/components/ui/load-failed-alert'
import { PageHeading } from '@/components/ui/page-heading'
import { parseSort, type SortState } from '@/lib/queue-page/sort'
import { sortRefresherRows } from '@/lib/training/refresher-sort'
import type { ColumnDef } from '@/lib/dashboard/csv-export'
import type { RefresherDueRow } from '@/lib/training/recert-admin'
import type { TrainingAudience } from '@/lib/training/dashboard-state'
import { useUrlParams } from '@/lib/use-url-params'
import { TAP_MD, TAP_SELECT_MD } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'
import { nudgeTrainingSupervisor, bulkNudgeTrainingSupervisors } from '../dashboard/nudge-actions'
import { useRowNudge } from '../dashboard/row-nudge'
import BulkNudgeButton from '../BulkNudgeButton'
import { buildRefresherMetrics, daysOverdue, refresherColumnsFor, refresherSections, refresherSortOptions } from './refresher-lens-config'
import { exportRefresherRows } from './refresher-export-actions'

// Overdue-age buckets, as recert-analytics.ts AgingBuckets, which counts each person once by their longest overdue item. Picking one implies
// overdue-only. An unknown `?age=` is no filter.
const AGE_BUCKETS = [
  { id: '0_30', label: '0–30 days', has: (d: number) => d <= 30 },
  { id: '31_60', label: '31–60 days', has: (d: number) => d >= 31 && d <= 60 },
  { id: '61_90', label: '61–90 days', has: (d: number) => d >= 61 && d <= 90 },
  { id: '90_plus', label: '90+ days', has: (d: number) => d > 90 },
] as const

type Picks = { trackId: string | null; clientId: string | null; moduleId: string | null; age: (typeof AGE_BUCKETS)[number] | null }

/** The track / client / module / overdue-age filters. Used for the screen AND the CSV rows, so the file mirrors the view.
 *  Age is per person: their longest overdue item among the rows the other filters leave picks the band, and all their overdue rows go with it. */
function applyRefresherFilters(rows: RefresherDueRow[], { trackId, clientId, moduleId, age }: Picks, today: string): RefresherDueRow[] {
  const inScope = rows.filter((r) => {
    if (trackId && r.curriculumId !== trackId) return false
    if (clientId && r.clientId !== clientId) return false
    if (moduleId && r.moduleId !== moduleId) return false
    return true
  })
  if (!age) return inScope
  const overdue = inScope.filter((r) => r.recertState === 'overdue')
  const longest = new Map<string, number>()
  for (const r of overdue) {
    const days = daysOverdue(r.dueAt, today)
    if (days !== null) longest.set(r.employeeId, Math.max(days, longest.get(r.employeeId) ?? 0))
  }
  return overdue.filter((r) => {
    const days = longest.get(r.employeeId)
    return days !== undefined && age.has(days)
  })
}

/** Distinct id → name pairs of the rows, by name. */
function options(rows: RefresherDueRow[], pick: (r: RefresherDueRow) => [string | null, string | null]) {
  const seen = new Map<string, string>()
  for (const r of rows) {
    const [id, name] = pick(r)
    if (id && name && !seen.has(id)) seen.set(id, name)
  }
  return [...seen].map(([id, name]) => ({ id, name })).sort((a, b) => a.name.localeCompare(b.name))
}

const PER_PAGE = 25
/** Each section pages on its own URL param. */
const PAGE_PARAMS = ['overdue_page', 'due_soon_page', 'up_to_date_page']
/** Any filter or sort change starts every section at page 1 again. */
function dropPages(p: URLSearchParams) {
  for (const k of PAGE_PARAMS) p.delete(k)
}
/** What "Clear filters" clears. `sort` is not a filter: it stays. */
const FILTER_PARAMS = ['q', 'det', 'track', 'client', 'module', 'age']
const NO_LINKS = { employees: false, detachments: false }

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
  /** The FULL det-scoped row set. */
  rows: RefresherDueRow[]
  initialDetachment: string | null
  exportParams: { detachmentId: string | null; audience: TrainingAudience }
  /** Server-provided PHT date (YYYY-MM-DD) — stable across SSR + hydration. */
  today: string
  audience: TrainingAudience
  /** The "due soon" window set in the training settings. */
  dueSoonDays: number
  /** canEditSection(access, 'training'): what the nudge actions check on the server. Omitted = no nudge controls. */
  canEdit?: boolean
  /** Whether names / detachments link to their records: the viewer can open that section. Omitted = plain text. */
  links?: { employees: boolean; detachments: boolean }
  /** The list's read did not load: the heading still shows, with an alert where the list would be. */
  loadFailed?: boolean
  /** Server-built content under the page heading (the office page's explanation). */
  introSlot?: ReactNode
}

export default function RefresherLensClient(props: Props) {
  const sp = useSearchParams()
  const { readParams, writeParams, hrefWith } = useUrlParams()
  // The detachment filter is the one real navigation: it re-runs the loader, so it shows as working.
  const [pending, startTransition] = useTransition()
  const { nudged, onNudge } = useRowNudge('training-refreshers:nudge', sendRefresherNudge)
  /** The last page turn made with a section's own pager, and the address it produced. Only that turn may move the window; Back/Forward forgets it. */
  const [turned, setTurned] = useState<{ id: string; at: string } | null>(null)
  useEffect(() => {
    const forget = () => setTurned(null)
    window.addEventListener('popstate', forget)
    return () => window.removeEventListener('popstate', forget)
  }, [])
  /** Up to date, folded or open by the person's own click; `q` ties the choice to the search it was made under. */
  const [fold, setFold] = useState<{ q: string; open: boolean } | null>(null)
  const searchReset = useRef<(() => void) | null>(null)

  const office = props.audience === 'office'
  const q = sp.get('q') ?? ''
  const trackId = sp.get('track')
  const clientId = sp.get('client')
  const moduleId = sp.get('module')
  const age = AGE_BUCKETS.find((b) => b.id === sp.get('age')) ?? null
  const sort: SortState = parseSort(sp.get('sort'))

  const setParam = useCallback((key: string, value: string | null) => {
    writeParams((p) => { if (value) p.set(key, value); else p.delete(key); dropPages(p) }, { push: true, shallow: true })
  }, [writeParams])
  // Replace, not push: one history entry per typing pause would make Back unusable.
  const setQ = useCallback((v: string) => {
    writeParams((p) => { if (v) p.set('q', v); else p.delete('q'); dropPages(p) }, { shallow: true })
  }, [writeParams])
  const setTrack = useCallback((id: string | null) => {
    writeParams((p) => {
      if (id) p.set('track', id)
      else p.delete('track')
      // A module of another track cannot survive a track switch: the pair matches nothing.
      const active = p.get('module')
      if (id && active && !props.rows.some((r) => r.moduleId === active && r.curriculumId === id)) p.delete('module')
      dropPages(p)
    }, { push: true, shallow: true })
  }, [writeParams, props.rows])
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
    const clear = (p: URLSearchParams) => { for (const k of ['q', 'track', 'client', 'module', 'age']) p.delete(k); dropPages(p) }
    if (props.initialDetachment || readParams().get('det')) {
      startTransition(() => writeParams((p) => { clear(p); p.delete('det') }, { push: true }))
    } else {
      writeParams(clear, { push: true, shallow: true })
    }
  }, [props.initialDetachment, readParams, writeParams])

  const qFiltered = useMemo(() => {
    const needle = q.trim().toLowerCase()
    if (!needle) return props.rows
    return props.rows.filter((r) => r.fullName.toLowerCase().includes(needle) || (r.guardCode ?? '').toLowerCase().includes(needle))
  }, [props.rows, q])
  const filteredRows = applyRefresherFilters(qFiltered, { trackId, clientId, moduleId, age }, props.today)

  // Options come from the rows BEFORE the filter they drive, so picking one never empties its own list.
  const tracks = useMemo(() => options(props.rows, (r) => [r.curriculumId, r.curriculumName ?? 'Untitled track']), [props.rows])
  const clients = useMemo(() => options(props.rows, (r) => [r.clientId, r.clientName]), [props.rows])
  const modules = useMemo(
    () => options(trackId ? props.rows.filter((r) => r.curriculumId === trackId) : props.rows, (r) => [r.moduleId, r.moduleTitle]),
    [props.rows, trackId],
  )
  /** Overdue count per track over the searched rows: what says whether a track is worth opening. */
  const trackOverdue: Record<string, number> = {}
  for (const r of qFiltered) if (r.recertState === 'overdue') trackOverdue[r.curriculumId] = (trackOverdue[r.curriculumId] ?? 0) + 1

  // Sorted over the FULL filtered set, before it is split into sections and paged.
  const sortedRows = sortRefresherRows(filteredRows, sort)

  // Nudges chase a guard through their supervisors: office records have none, and a view-only admin is refused by the server (edit axis).
  const canNudge = !office && Boolean(props.canEdit)

  // "Nudge all overdue": every overdue guard in the current view, once each. The module is named only when the view is down to one.
  const overdue = filteredRows.filter((r) => r.recertState === 'overdue')
  const overdueIds = [...new Set(overdue.map((r) => r.employeeId))]
  const overdueTitles = new Set(overdue.map((r) => r.moduleTitle))
  const overdueModule = overdueTitles.size === 1 ? [...overdueTitles][0] : null

  // Removable chips on the result line. The hrefs are the fallback for a middle-click.
  const hrefWithout = (...keys: string[]) => hrefWith((p) => { for (const k of keys) p.delete(k); dropPages(p) })
  const activeFilters: { key: string; label: string; clearHref: string; onClear: () => void }[] = []
  const chip = (key: string, label: string, onClear: () => void) => activeFilters.push({ key, label, clearHref: hrefWithout(key), onClear })
  if (q) chip('q', `“${q}”`, () => setQ(''))
  // The detachment's name isn't a prop, but every row of a det-filtered set carries it.
  if (props.initialDetachment) chip('det', props.rows.find((r) => r.detachmentId === props.initialDetachment)?.detachmentName ?? 'Detachment', () => pushDetachment(null))
  if (trackId) chip('track', `Track: ${tracks.find((t) => t.id === trackId)?.name ?? 'Track'}`, () => setTrack(null))
  if (clientId) chip('client', clients.find((c) => c.id === clientId)?.name ?? 'Client', () => setParam('client', null))
  if (moduleId) chip('module', `Module: ${props.rows.find((r) => r.moduleId === moduleId)?.moduleTitle ?? 'Module'}`, () => setParam('module', null))
  if (age) chip('age', `Longest overdue: ${age.label}`, () => setParam('age', null))
  const filtersActive = activeFilters.length > 0

  const columns = refresherColumnsFor({
    audience: props.audience, links: props.links ?? NO_LINKS, today: props.today, canNudge, nudged, onNudge, sort, onSort,
  })

  const upToDateOpen = fold && fold.q === q ? fold.open : Boolean(q) || sp.has('up_to_date_page')
  const goToPage = (id: string, n: number) => {
    // Page 1 drops `up_to_date_page`, which would otherwise fold the section under the person's thumb.
    if (id === 'up_to_date') setFold({ q, open: true })
    const key = `${id}_page`
    writeParams((p) => {
      if (n <= 1) p.delete(key); else p.set(key, String(n))
      setTurned({ id, at: p.toString() })
    }, { push: true, shallow: true })
  }

  const selectClass = cn(TAP_SELECT_MD, SELECT_CLASS, 'w-full min-w-0 sm:w-auto sm:max-w-[18rem]')
  const listShown = !props.loadFailed
  // The detachment carries over to Expiring Files as its `?detachment=`.
  const expiringFilesHref = `/dashboard/admin/deployment/expiring-files${props.initialDetachment ? `?detachment=${props.initialDetachment}` : ''}`

  return (
    <div className="space-y-4">
      <PageHeading
        title="Training refreshers"
        caption={office ? 'Admins and managers' : 'Modules that must be passed again on a schedule'}
        action={listShown && canNudge && overdueIds.length > 0 ? (
          // The heading resets its actions' height, so the button's own is set here.
          <div className="[&>button]:w-full md:[&>button]:min-h-9 md:[&>button]:w-auto">
            <BulkNudgeButton
              // The ids are still the previous detachment's until the picked one lands.
              disabled={pending}
              guardCount={overdueIds.length}
              scopeKey={`${overdueModule ?? ''}|${[...overdueIds].sort().join(',')}`}
              label={`Nudge all overdue (${overdueIds.length})`}
              title="Send one notification per detachment covering every overdue guard currently matching these filters"
              run={() => bulkNudgeTrainingSupervisors(overdueIds, { kind: 'refresher' as const, moduleTitle: overdueModule })}
            />
          </div>
        ) : undefined}
        secondary={listShown ? (
          <>
            <Link href={expiringFilesHref} className={cn(buttonVariants({ variant: 'outline' }), TAP_MD, 'inline-flex items-center md:h-9')}>Expiring files</Link>
            <ListExportMenu<RefresherDueRow>
              label="Training Refreshers"
              triggerLabel="Export"
              csv={{
                // Server-computed (props.today): the filename is a real DOM attribute.
                filename: `training-refreshers-${props.today}.csv`,
                columns: REFRESHER_CSV_COLUMNS,
                // Live filters and order merged at download time, so the CSV matches what is on screen.
                fetchRows: async () => {
                  const rows = await exportRefresherRows({ ...props.exportParams, q }) as unknown as RefresherDueRow[]
                  return sortRefresherRows(applyRefresherFilters(rows, { trackId, clientId, moduleId, age }, props.today), sort)
                },
              }}
            />
          </>
        ) : undefined}
      />
      {props.introSlot}
      {props.loadFailed && <LoadFailedAlert what="the refresher list" />}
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
            clearAllHref={hrefWithout(...FILTER_PARAMS)}
            onClearAll={clearAllFilters}
            onBeforeClear={(key) => { if (key === 'q' || key === 'all') searchReset.current?.() }}
            noun="certification"
          />
          <FilterRow
            searchValue={q}
            searchPlaceholder={office ? 'Search name…' : 'Search guard or code…'}
            onSearchCommit={(v) => setQ(v.trim())}
            searchResetRef={searchReset}
            detachmentId={office ? undefined : props.initialDetachment}
            onDetachmentCommit={office ? undefined : pushDetachment}
          >
            {/* With one track there is no choice and no control. */}
            {tracks.length > 1 && (
              <select value={trackId ?? ''} onChange={(e) => setTrack(e.currentTarget.value || null)} aria-label="Filter by track" className={selectClass}>
                <option value="">All tracks</option>
                {tracks.map((t) => <option key={t.id} value={t.id}>{t.name}{trackOverdue[t.id] ? ` (${trackOverdue[t.id]} overdue)` : ''}</option>)}
              </select>
            )}
            {(modules.length > 1 || moduleId) && (
              <select value={moduleId ?? ''} onChange={(e) => setParam('module', e.currentTarget.value || null)} aria-label="Filter by module" className={selectClass}>
                <option value="">All modules</option>
                {modules.map((m) => <option key={m.id} value={m.id}>{m.name}</option>)}
              </select>
            )}
            {/* An office record has no site, so no client either. */}
            {!office && (
              <select value={clientId ?? ''} onChange={(e) => setParam('client', e.currentTarget.value || null)} aria-label="Filter by client" className={selectClass}>
                <option value="">All clients</option>
                {clients.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
              </select>
            )}
            <select value={age?.id ?? ''} onChange={(e) => setParam('age', e.currentTarget.value || null)} aria-label="Filter by overdue age" className={selectClass}>
              <option value="">All overdue ages</option>
              {AGE_BUCKETS.map((b) => <option key={b.id} value={b.id}>Longest overdue: {b.label}</option>)}
            </select>
          </FilterRow>
          {/* Three tiles: one row from `lg`, set from here so the shared strip stays as other pages have it. */}
          <div className="lg:[&>div]:grid-cols-3"><SLAMetricStrip metrics={buildRefresherMetrics(filteredRows, props.dueSoonDays, props.audience)} /></div>
          <div className="[&_select]:min-h-[44px]"><MobileSort options={refresherSortOptions(props.audience)} state={sort} setSort={setSort} /></div>
          {refresherSections(props.dueSoonDays).map((t) => {
            const all = sortedRows.filter((r) => r.recertState === t.id)
            const last = Math.max(1, Math.ceil(all.length / PER_PAGE))
            // A page past the end (an old link, a narrower filter) shows the last page.
            const page = Math.min(last, Math.max(1, parseInt(sp.get(`${t.id}_page`) ?? '1', 10) || 1))
            const rows = all.slice((page - 1) * PER_PAGE, page * PER_PAGE)
            const foldable = t.id === 'up_to_date' && all.length > 0
            const open = !foldable || upToDateOpen
            return (
              <SectionPanel key={t.id} title={t.label} count={all.length} definition={t.definition}>
                {foldable && (
                  <Button type="button" variant="outline" className={cn(TAP_MD, open && 'mb-3')} aria-expanded={open} onClick={() => setFold({ q, open: !open })}>
                    {open ? 'Hide' : `Show ${all.length} up to date`}
                  </Button>
                )}
                {open && (
                  <>
                    <ResponsiveTable
                      columns={columns}
                      rows={rows}
                      rowKey={(r) => r.completionId}
                      cardVariant="list"
                      rowPadClass="py-3"
                      tableMinWidth={office ? '1000px' : '1200px'}
                      page={page}
                      holdScreen={!(turned?.id === t.id && turned.at === sp.toString())}
                      emptyState={filtersActive
                        ? <EmptyState kind="no-match" message="No certifications match these filters." onClearFilters={clearAllFilters} />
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
      <BackToTop />
    </div>
  )
}

const sendRefresherNudge = (employeeId: string) => nudgeTrainingSupervisor(employeeId, { kind: 'refresher' })
