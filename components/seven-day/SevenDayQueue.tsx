'use client'

// The 7th-Day Duty tab: sections by status, filters (all in the URL, read by the server), the deep-link banner, bulk copy, the dialogs and
// the history drawer. Everything it receives is plain data. A finished write paints the day it re-read (else its new status and version) here
// first (h22), so Copy right after a write has the new decision / reason; the action has already revalidated the page, so no refresh runs on success.
import { useCallback, useEffect, useMemo, useRef, useState, useTransition } from 'react'
import { toast } from 'sonner'
import { Button } from '@/components/ui/button'
import { StatusChip } from '@/components/ui/status-chip'
import { EmptyState } from '@/components/ui/empty-state'
import { LoadFailedAlert } from '@/components/ui/load-failed-alert'
import DetachmentPicker from '@/components/pickers/DetachmentPicker'
import { emptyTextFor } from '@/lib/deviations/load-error'
import type { DeviationActionRecord, DutyStreakWarning } from '@/components/reports/NonComplianceDashboard'
import { useUrlParams } from '@/lib/use-url-params'
import { copySevenDayBulk } from '@/lib/seven-day/copy'
import type { SevenDayRights } from '@/lib/seven-day/rights'
import type { SevenDayAdvance, SevenDayClientKind, SevenDayDay, SevenDayGroup, SevenDayPage, SevenDayStatus } from '@/lib/seven-day/types'
import { TAP_MD, TAP_SELECT_MD } from '@/lib/ui/tap-target'
import { DecideDialog, type DecideOutcome, type DecideTarget } from './DecideDialog'
import { DutyStreakWarningPanel } from './DutyStreakWarningPanel'
import { HistoryDrawer } from './HistoryDrawer'
import { StreakGroupRow, type RowActions } from './StreakGroupRow'
import { SubmitDialog, type SubmitTarget } from './SubmitDialog'
import { SECTION_ORDER, SECTION_TITLES, guardLabel, type WriteDone } from './helpers'

const FATAL = { sources: [] as string[], fatal: true, timedOut: false, detail: null }
const SEARCH_DEBOUNCE_MS = 400

export type SevenDayQueueProps = {
  clientKind: SevenDayClientKind
  /** Server-computed PHT today (the bulk copy header); never the device clock. */
  today: string
  viewerId: string
  rights: SevenDayRights
  /** Null with `loadError`: a failed read is never an empty queue. */
  page: SevenDayPage | null
  loadError: string | null
  /** The group a `?case=` link points at, even outside the filter; `caseRequested` without it = not readable. */
  linkedGroup: SevenDayGroup | null
  caseRequested: boolean
  /** The `?case=` read FAILED (not 'not readable'): said so, never shown as a missing case. */
  linkedLoadFailed: boolean
  /** The old Non-Compliance reasons could not be read: the history drawer says so instead of 'Nothing recorded yet'. */
  legacyLoadFailed: boolean
  legacy: Record<string, DeviationActionRecord[]>
  /** The chosen SA's sites (`?sa=`), read on the server; null = no SA filter, empty = the read failed. Only days at these sites are pre-ticked. */
  saSites: string[] | null
  dutyWarnings: DutyStreakWarning[]
  warningsLoadFailed: boolean
  saOptions: { id: string; name: string }[]
  canFilterBySa: boolean
  filters: { status: string; sa: string; detachment: string; detachmentName: string; q: string; overdueOnly: boolean; showVoid: boolean; offset: number; limit: number }
}

export default function SevenDayQueue(props: SevenDayQueueProps) {
  const { clientKind, today, viewerId, rights, page, loadError, linkedGroup, caseRequested, legacy, filters } = props
  const { writeParams } = useUrlParams()
  const [pending, startTransition] = useTransition()
  const navigate = useCallback((u: Record<string, string | null>, opts: { push: boolean } = { push: true }) => {
    startTransition(() => writeParams((p) => { for (const [k, v] of Object.entries(u)) { if (v === null || v === '') p.delete(k); else p.set(k, v) } }, opts))
  }, [writeParams])

  // Painted results: day id -> new status / version (and the re-read day when the action had one), dropped as soon as the server sends fresh data.
  const [overrides, setOverrides] = useState<Record<string, { status: SevenDayStatus; version: number; day: SevenDayDay | null }>>({})
  const [advanceOverrides, setAdvanceOverrides] = useState<Record<string, { status: SevenDayAdvance['status']; version: number }>>({})
  const [requestedGuards, setRequestedGuards] = useState<Set<string>>(new Set())
  useEffect(() => { setOverrides({}); setAdvanceOverrides({}); setRequestedGuards(new Set()) }, [page, linkedGroup])

  const paint = useCallback((g: SevenDayGroup): SevenDayGroup => ({
    ...g, days: g.days.map((d) => {
      const o = overrides[d.id]
      return o ? (o.day ?? { ...d, status: o.status, version: o.version }) : d
    }),
  }), [overrides])
  const groups = useMemo(() => (page?.groups ?? []).map(paint), [page, paint])
  const linked = useMemo(() => (linkedGroup ? paint(linkedGroup) : null), [linkedGroup, paint])
  const advance = useMemo(() => (page?.advance ?? []).map((a) => (advanceOverrides[a.id] ? { ...a, ...advanceOverrides[a.id] } : a)), [page, advanceOverrides])

  const [submit, setSubmit] = useState<SubmitTarget | null>(null)
  const [decide, setDecide] = useState<{ target: DecideTarget; outcome: DecideOutcome } | null>(null)
  const [history, setHistory] = useState<SevenDayGroup | null>(null)

  const onDone = (done: WriteDone) => {
    if (done.kind === 'days') setOverrides((o) => ({ ...o, ...Object.fromEntries(done.rows.map((r) => [r.id, { status: r.status, version: r.version, day: r.day ?? null }])) }))
    else {
      setAdvanceOverrides((o) => ({ ...o, [done.row.id]: { status: done.row.status, version: done.row.version } }))
      setRequestedGuards((s) => new Set(s).add(done.guardId))
    }
  }

  const actions: RowActions = {
    onJustify: (group, days) => setSubmit({ kind: 'days', group, days }),
    onDecide: (group, days, outcome) => setDecide({ target: { kind: 'days', days, guardName: guardLabel(group) }, outcome }),
    onHistory: setHistory,
  }

  // Search: typed text is a draft; the debounce writes it to the URL (the server reads it), only when it differs from the last value written.
  const [draft, setDraft] = useState(filters.q)
  const lastQ = useRef(filters.q.trim())
  useEffect(() => {
    const next = draft.trim()
    if (next === lastQ.current) return
    const t = setTimeout(() => { lastQ.current = next; // `q` is read by the server, so it navigates (replace: typing must not stack history entries).
      navigate({ q: next || null, offset: null }, { push: false }) }, SEARCH_DEBOUNCE_MS)
    return () => clearTimeout(t)
  }, [draft, navigate])

  // Back / Forward changes the URL (and the results) without typing: show that entry's q. Setting lastQ first keeps the debounce from navigating away.
  useEffect(() => {
    function onPopState() {
      const q = new URLSearchParams(window.location.search).get('q') ?? ''
      lastQ.current = q.trim()
      setDraft(q)
    }
    window.addEventListener('popstate', onPopState)
    return () => window.removeEventListener('popstate', onPopState)
  }, [])

  const showVoid = filters.showVoid || filters.status === 'void'
  const sections = SECTION_ORDER.filter((s) => (s !== 'void' || showVoid) && (!filters.status || filters.status === s))
  const counts = page?.counts
  // A decision can shrink a filtered list while the URL keeps its offset: Previous then steps back to the last page that still has rows.
  const lastPageOffset = page ? Math.max(0, Math.floor((page.total_groups - 1) / filters.limit) * filters.limit) : 0
  const failedEmpty = emptyTextFor(loadError ? FATAL : null, 'Nothing here.')
  const filtered = !!(filters.status || filters.sa || filters.detachment || filters.q || filters.overdueOnly)
  const clearFilters = () => {
    setDraft('')
    lastQ.current = ''
    navigate({ status: null, sa: null, detachment: null, q: null, overdue: null, offset: null })
  }

  async function bulkCopy() {
    try { await copySevenDayBulk(groups, today); toast.success('Copied') } catch { toast.error("Couldn't copy. Try again.") }
  }
  const advanceDecide = (a: SevenDayAdvance, outcome: Exclude<DecideOutcome, 'reopen'>) => setDecide({ target: { kind: 'advance', request: a }, outcome })

  const rowFor = (g: SevenDayGroup, s: SevenDayStatus, highlighted: boolean) => (
    <StreakGroupRow key={`${g.guard_id}:${g.streak_start}:${s}:${filters.detachment}:${props.saSites ? `[${props.saSites.join('+')}]` : '-'}:${g.days.map((d) => `${d.id}.${d.version}.${d.status}`).join(',')}`}
      group={g} status={s} rights={rights} viewerId={viewerId} highlighted={highlighted} siteFilter={filters.detachment} saSites={props.saSites} actions={actions} />
  )

  return (
    <div className="space-y-4">
      {loadError && <LoadFailedAlert what="the 7th-day duty list" />}
      {loadError && <p role="status" className="text-sm text-muted-foreground">{loadError}</p>}

      {caseRequested && linked && (
        <div role="status" className="rounded-lg border bg-info-bg p-3 text-sm text-info-fg">
          <p className="mb-2 font-medium">Shown from a link</p>
          <ul className="space-y-2">{SECTION_ORDER.filter((s) => linked.days.some((d) => d.status === s)).map((s) => rowFor(linked, s, true))}</ul>
        </div>
      )}
      {caseRequested && !linked && !loadError && (props.linkedLoadFailed
        ? <p role="status" className="rounded-lg border p-3 text-sm">Couldn't load this case — reload and try again.</p>
        : <p role="status" className="rounded-lg border p-3 text-sm">This case is not available to you, or it no longer exists.</p>)}

      <div className={`grid gap-3 sm:grid-cols-2 lg:grid-cols-4 ${pending ? 'opacity-60' : ''}`}>
        <select aria-label="Status" value={filters.status} onChange={(e) => navigate({ status: e.target.value || null, offset: null })} className={`${TAP_SELECT_MD} rounded-lg border px-3 py-2 text-base md:text-sm`}>
          <option value="">All statuses</option>
          {SECTION_ORDER.filter((s) => s !== 'void').map((s) => <option key={s} value={s}>{SECTION_TITLES[s]}</option>)}
        </select>
        {props.canFilterBySa && (
          <select aria-label="Security Assistant" value={filters.sa} onChange={(e) => navigate({ sa: e.target.value || null, offset: null })} className={`${TAP_SELECT_MD} rounded-lg border px-3 py-2 text-base md:text-sm`}>
            <option value="">All Security Assistants</option>
            {props.saOptions.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
          </select>
        )}
        <DetachmentPicker name="detachment" defaultValue={filters.detachment} defaultLabel={filters.detachmentName} placeholder="Filter by detachment…" onChange={(d) => navigate({ detachment: d?.id ?? null, offset: null })} />
        <input type="search" aria-label="Search guard" value={draft} onChange={(e) => setDraft(e.target.value)} placeholder="Search guard name or code…" className={`${TAP_MD} rounded-lg border px-3 py-2 text-base md:text-sm`} />
      </div>
      <div className="flex flex-wrap items-center gap-3 text-sm">
        <label className={`${TAP_MD} inline-flex items-center gap-2`}><input type="checkbox" checked={filters.overdueOnly} onChange={(e) => navigate({ overdue: e.target.checked ? '1' : null, offset: null })} /> Overdue only</label>
        <label className={`${TAP_MD} inline-flex items-center gap-2`}><input type="checkbox" checked={showVoid} onChange={(e) => navigate({ void: e.target.checked ? '1' : null, offset: null })} /> Show void</label>
        {counts && counts.overdue > 0 && <StatusChip tone="danger">Overdue {counts.overdue}</StatusChip>}
        {counts && counts.advance_for_approval > 0 && <StatusChip tone="info">Advance requests for approval {counts.advance_for_approval}</StatusChip>}
        {filtered && <Button type="button" variant="ghost" className={TAP_MD} onClick={clearFilters}>Clear filters</Button>}
        <Button type="button" variant="outline" className={`${TAP_MD} ml-auto`} disabled={groups.length === 0} onClick={bulkCopy}>Copy all on this page</Button>
      </div>

      {sections.map((s) => {
        const rows = groups.filter((g) => g.days.some((d) => d.status === s))
        return (
          <section key={s} aria-label={SECTION_TITLES[s]} className="space-y-2">
            <h2 className="text-base font-semibold">{SECTION_TITLES[s]}{counts ? <span className="ml-2 text-sm font-normal text-muted-foreground">{counts.by_status[s]}</span> : null}</h2>
            {rows.length === 0
              ? (filtered && !loadError ? <EmptyState kind="no-match" message="Nothing matches these filters." onClearFilters={clearFilters} /> : <p className="text-sm text-muted-foreground">{failedEmpty}</p>)
              : <ul className="space-y-2">{rows.map((g) => rowFor(g, s, linked?.days.some((d) => g.days.some((x) => x.id === d.id)) ?? false))}</ul>}
          </section>
        )
      })}

      {page && (page.total_groups > filters.limit || filters.offset > 0) && (
        <div className="flex items-center gap-2">
          <Button type="button" variant="outline" className={TAP_MD} disabled={filters.offset <= 0} onClick={() => navigate({ offset: String(Math.max(0, Math.min(filters.offset - filters.limit, lastPageOffset))) })}>Previous</Button>
          <span className="text-sm text-muted-foreground">{filters.offset >= page.total_groups ? '0' : `${filters.offset + 1}–${Math.min(filters.offset + filters.limit, page.total_groups)}`} of {page.total_groups}</span>
          <Button type="button" variant="outline" className={TAP_MD} disabled={filters.offset + filters.limit >= page.total_groups} onClick={() => navigate({ offset: String(filters.offset + filters.limit) })}>Next</Button>
        </div>
      )}

      {page && page.advance_total > advance.length && (
        <p role="status" className="text-sm text-muted-foreground">Showing {advance.length} of {page.advance_total} advance requests. Use the filters above to reach the rest; a guard listed under Request ahead may already have one that is not shown.</p>
      )}

      <DutyStreakWarningPanel
        rows={props.dutyWarnings} advance={advance} requestedGuards={requestedGuards} rights={rights} viewerId={viewerId}
        emptyText={props.warningsLoadFailed ? "Couldn't load — this is not a zero." : 'No guards approaching the 7th-day threshold.'}
        onRequest={(r) => setSubmit({ kind: 'advance', guardId: r.guardId, guardName: r.guardName, latestWorkDate: r.latestWorkDate, detachmentName: r.detachmentName })}
        onResubmit={(request) => setSubmit({ kind: 'resubmit', request })}
        onDecide={advanceDecide}
      />

      {submit && <SubmitDialog target={submit} onClose={() => setSubmit(null)} onDone={onDone} />}
      {decide && <DecideDialog target={decide.target} outcome={decide.outcome} onClose={() => setDecide(null)} onDone={onDone} />}
      {history && <HistoryDrawer group={history} legacy={legacy} legacyLoadFailed={props.legacyLoadFailed} onClose={() => setHistory(null)} />}
    </div>
  )
}

export type { SevenDayDay }
