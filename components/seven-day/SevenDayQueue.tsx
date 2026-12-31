'use client'

// The 7th-Day Duty tab: "To do" (every open case, in blocks) and "Filed" (the paged list of cases with a reason), the filters (all in the URL,
// read by the server), the deep-link banner, the forms and the history drawer. Everything it receives is plain data. All the page's state lives
// here, so ticks and the words about the last send survive a look at the other tab. A finished write is painted here first
// (use-painted-writes.ts); no refresh runs on success.
import { useCallback, useEffect, useId, useMemo, useRef, useState, useTransition } from 'react'
import { useSearchParams } from 'next/navigation'
import { ChevronDown, ChevronUp } from 'lucide-react'
import { toast } from 'sonner'
import RowMenu, { type RowMenuItem } from '@/components/admin/list/RowMenu'
import { Button } from '@/components/ui/button'
import { EmptyState } from '@/components/ui/empty-state'
import { LoadFailedAlert } from '@/components/ui/load-failed-alert'
import { LayoutSwitch } from '@/components/ui/layout-switch'
import DetachmentPicker from '@/components/pickers/DetachmentPicker'
import type { DeviationActionRecord, DutyStreakWarning } from '@/components/reports/NonComplianceDashboard'
import { useUrlParams } from '@/lib/use-url-params'
import { approvalKey } from '@/lib/seven-day/approvals'
import { copySevenDay, copySevenDayBulk } from '@/lib/seven-day/copy'
import type { SevenDayRights } from '@/lib/seven-day/rights'
import {
  SEVEN_DAY_MAX_BULK_CASES, type SevenDayAdvance, type SevenDayClientKind, type SevenDayDay, type SevenDayGroup, type SevenDayOpenList,
  type SevenDayPage, type SevenDayStatus,
} from '@/lib/seven-day/types'
import type { PageLayout } from '@/lib/ui/page-layout'
import { TAP_MD, TAP_SELECT_MD } from '@/lib/ui/tap-target'
import { usePageLayout } from '@/lib/ui/use-page-layout'
import { cn } from '@/lib/utils'
import { plural } from './approvals/model'
import { DecideDialog, type DecideOutcome, type DecideTarget } from './DecideDialog'
import { DutyStreakWarningPanel } from './DutyStreakWarningPanel'
import { FileOutcomeNotice } from './duty/FileOutcomeNotice'
import { buildToDo, caseSignature, newestReason, toDoTotals, type ToDoCase, type ToDoLists } from './duty/model'
import { ToDoList } from './duty/ToDoList'
import type { ToDoRowActions } from './duty/ToDoRow'
import { useFileReasons, type FileItem, type FileVia } from './duty/use-file-reasons'
import { ACTION_COL, NAME_COL, PIN_LEFT, PIN_RIGHT, PinnedTable } from './case-list/PinnedTable'
import { HistoryDrawer } from './HistoryDrawer'
import { PayrollListDialog, type PayrollOptions } from './PayrollListButton'
import { filedRowStart, StreakGroupRow, type FiledRowState, type RowActions } from './StreakGroupRow'
import { SubmitDialog, type SubmitTarget } from './SubmitDialog'
import { FILED_STATUSES, MAX_DAYS_PER_WRITE, SECTION_ORDER, SECTION_TITLES, guardLabel } from './helpers'
import { usePaintedWrites } from './use-painted-writes'

const SEARCH_DEBOUNCE_MS = 400
const NO_CASES: ToDoLists = { confirm: [], fresh: [], older: [], returned: [] }

type Tab = 'todo' | 'filed'

/** `tab` is this page's own; without it, an address that asks for something only the Filed tab has starts there. */
function readTab(p: { get: (key: string) => string | null }): Tab {
  const tab = p.get('tab')
  if (tab === 'todo' || tab === 'filed') return tab
  return FILED_STATUSES.includes(p.get('status') as SevenDayStatus) || p.get('void') === '1' || p.get('offset') !== null ? 'filed' : 'todo'
}

export type SevenDayQueueProps = {
  clientKind: SevenDayClientKind
  /** Server-computed PHT today (the bulk copy header, and "yesterday" for the to-do list); never the device clock. */
  today: string
  viewerId: string
  rights: SevenDayRights
  /** The layout the server drew (the person's saved choice, else the device's). */
  initialLayout: PageLayout
  /** For "Payroll list" in the page menu below md. */
  payroll: PayrollOptions
  /** Every open case; null = that read failed. */
  open: SevenDayOpenList | null
  /** The To do tab's reads (the open list, or the sites it is narrowed by) failed: never an empty list. */
  openError: string | null
  /** The filed list. Null with `loadError`: a failed read is never an empty list. */
  page: SevenDayPage | null
  loadError: string | null
  /** The sites whose days this viewer may file for (null = no limit; empty when they could not be read). */
  fileSites: string[] | null
  /** The list is this person's own (an SA, or a head SA who picked an SA): "Confirm today" starts ticked. */
  ownList: boolean
  /** The group a `?case=` link points at, even outside the filter; `caseRequested` without it = not readable. */
  linkedGroup: SevenDayGroup | null
  caseRequested: boolean
  /** The `?case=` read FAILED (not 'not readable'): said so, never shown as a missing case. */
  linkedLoadFailed: boolean
  /** The old Non-Compliance reasons could not be read: the history drawer says so instead of 'Nothing recorded yet'. */
  legacyLoadFailed: boolean
  legacy: Record<string, DeviationActionRecord[]>
  /** The chosen SA's sites (`?sa=`), read on the server; null = no SA filter, empty = the read failed. */
  saSites: string[] | null
  dutyWarnings: DutyStreakWarning[]
  warningsLoadFailed: boolean
  saOptions: { id: string; name: string }[]
  canFilterBySa: boolean
  filters: { status: string; sa: string; detachment: string; detachmentName: string; q: string; overdueOnly: boolean; showVoid: boolean; offset: number; limit: number }
}

export default function SevenDayQueue(props: SevenDayQueueProps) {
  const { clientKind, today, viewerId, rights, open, openError, page, loadError, fileSites, saSites, linkedGroup, caseRequested, legacy, filters } = props
  const { writeParams } = useUrlParams()
  const [layout, setLayout] = usePageLayout(props.initialLayout)
  const [payrollOpen, setPayrollOpen] = useState(false)
  const pageMenu = useRef<HTMLDivElement>(null)
  const [pending, startTransition] = useTransition()
  const navigate = useCallback((u: Record<string, string | null>, opts: { push: boolean } = { push: true }) => {
    startTransition(() => writeParams((p) => { for (const [k, v] of Object.entries(u)) { if (v === null || v === '') p.delete(k); else p.set(k, v) } }, opts))
  }, [writeParams])

  const { paint, paintDecisions, paintAdvance, onDone, requestedGuards } = usePaintedWrites(open, page, linkedGroup)
  const linked = useMemo(() => (linkedGroup ? paint(linkedGroup) : null), [linkedGroup, paint])
  const filed = useMemo(() => (page?.groups ?? []).map(paintDecisions), [page, paintDecisions])
  const advance = useMemo(() => (open ? open.advance.map(paintAdvance) : null), [open, paintAdvance])
  const lists = useMemo(
    () => (open && !openError
      ? buildToDo(open.groups.map(paint), { today, fileSites, saSites, detachmentId: filters.detachment, overdueOnly: filters.overdueOnly })
      : NO_CASES),
    [open, openError, paint, today, fileSites, saSites, filters.detachment, filters.overdueOnly],
  )
  const cases = [...lists.confirm, ...lists.fresh, ...lists.older, ...lists.returned]
  const totals = toDoTotals(lists)
  /** The To do list is all there: only then may it be counted, or called done. */
  const complete = !!open && !openError && !open.truncated

  const [submit, setSubmit] = useState<SubmitTarget | null>(null)
  const [decide, setDecide] = useState<{ target: DecideTarget; outcome: DecideOutcome } | null>(null)
  const [history, setHistory] = useState<SevenDayGroup | null>(null)

  // Ticks. A case nobody touched has the default; one ticked by hand, or sent, is on only while what was ticked or sent still stands
  // (caseSignature; '' = off for good).
  const [picks, setPicks] = useState<ReadonlyMap<string, string>>(new Map())
  const defaultOn = new Set(props.ownList && rights.canSubmit ? lists.confirm.filter((c) => !c.tooMany).slice(0, SEVEN_DAY_MAX_BULK_CASES).map((c) => c.key) : [])
  const isOn = (c: ToDoCase) => !c.tooMany && (picks.has(c.key) ? picks.get(c.key) === caseSignature(c) : defaultOn.has(c.key))
  const onTick = (ticked: readonly ToDoCase[], on: boolean) => setPicks((p) => new Map([...p, ...ticked.map((c) => [c.key, on ? caseSignature(c) : ''] as const)]))

  const { running, outcome, dismiss, file } = useFileReasons({ onDone })
  const send = (items: FileItem[], via: FileVia) => {
    setPicks(new Map([...picks, ...items.map((item) => {
      const row = cases.find((c) => c.key === item.case.key)
      return [item.case.key, row && isOn(row) ? caseSignature(item.case) : ''] as const
    })]))
    return file(items, via)
  }
  const confirmSame = (chosen: ToDoCase[]) => {
    void send(chosen.flatMap((c) => (c.last ? [{ case: c, days: c.days, preset: c.last.reason_preset, text: c.last.reason_text, asked: c.last.reliever_asked ?? null }] : [])), 'confirm')
  }

  // One case's form may start with a reason. A streak can span sites, so it comes only from the viewer's sites, the chosen store and the chosen
  // SA. Not `last` on the case: the tick's signature and "Confirm today" stand on that one. Void days are left out, as buildToDo does.
  const giveReason = (items: ToDoCase[], unticked?: string[]) => setSubmit({
    kind: 'cases', items, unticked,
    startWith: items.length === 1 ? newestReason(items[0].group.days.filter((d) => d.status !== 'void' && (!fileSites || fileSites.includes(d.detachment_id))
      && (!filters.detachment || d.detachment_id === filters.detachment) && (!saSites || saSites.includes(d.detachment_id)))) : null,
  })
  const actions: RowActions = {
    onJustify: (group, days: SevenDayDay[], unticked) => giveReason([{
      key: approvalKey(group), group, days, tooMany: days.length > MAX_DAYS_PER_WRITE, block: null,
      last: newestReason(group.days.filter((d) => !fileSites || fileSites.includes(d.detachment_id))),
    }], unticked),
    onDecide: (group, days, result) => setDecide({ target: { kind: 'days', days, guardName: guardLabel(group) }, outcome: result }),
    onHistory: setHistory,
  }
  const rowActions: ToDoRowActions = {
    onCopy: async (c) => {
      try { await copySevenDay(c.group, c.days.map((d) => d.id)); toast.success('Copied') } catch { toast.error("Couldn't copy. Try again.") }
    },
    onHistory: (c) => setHistory(c.group),
    onGive: (c) => giveReason([c]),
  }

  // The tab, and the block a `#coming-up` link points at. Both are this page's own: the server never reads them.
  const params = useSearchParams()
  const [tab, setTab] = useState<Tab>(() => readTab(params))
  const [comingOpen, setComingOpen] = useState<boolean | null>(null)
  const [jump, setJump] = useState(false)
  const jumped = useCallback(() => setJump(false), [])
  const chooseTab = (next: Tab) => {
    setTab(next)
    writeParams((p) => p.set('tab', next), { shallow: true })
  }

  // Phones: the filters sit behind a "Filters (N)" button; from md up they are always shown. Hidden, not unmounted: a typed search stays.
  const [filtersOpen, setFiltersOpen] = useState(false)
  const fieldsId = useId()
  const toggleId = useId()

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

  useEffect(() => {
    function toComingUp() {
      if (window.location.hash !== '#coming-up') return
      setTab('todo')
      setComingOpen(true)
      setJump(true)
    }
    // Back / Forward changes the URL (and the results) without typing: show that entry's q and tab. Setting lastQ first keeps the debounce from
    // navigating away.
    function onPopState() {
      const now = new URLSearchParams(window.location.search)
      const q = now.get('q') ?? ''
      lastQ.current = q.trim()
      setDraft(q)
      setTab(readTab(now))
      toComingUp()
    }
    toComingUp()
    window.addEventListener('popstate', onPopState)
    window.addEventListener('hashchange', toComingUp)
    return () => {
      window.removeEventListener('popstate', onPopState)
      window.removeEventListener('hashchange', toComingUp)
    }
  }, [])

  const showVoid = filters.showVoid || filters.status === 'void'
  const shownStatuses: readonly SevenDayStatus[] = filters.status ? [filters.status as SevenDayStatus] : showVoid ? [...FILED_STATUSES, 'void'] : FILED_STATUSES
  const filtered = !!(filters.sa || filters.detachment || filters.q || (tab === 'todo' ? filters.overdueOnly : filters.status))
  // The N of "Filters (N)": what `filtered` looks at on this tab, plus Show void on Filed.
  const filterCount = [filters.sa, filters.detachment, filters.q, ...(tab === 'todo' ? [filters.overdueOnly] : [filters.status, filters.showVoid])].filter(Boolean).length
  const clearFilters = () => {
    setDraft('')
    lastQ.current = ''
    navigate({ status: null, sa: null, detachment: null, q: null, overdue: null, offset: null, ...(tab === 'filed' ? { void: null } : {}) })
  }

  // A returned advance request at one of the viewer's sites is work still to do, and a cut list of requests may hide one.
  const requestWaiting = !!advance?.some((a) => a.status === 'returned' && (!fileSites || fileSites.includes(a.detachment_id)))
  const requestsCut = !!open && open.advanceTotal > open.advance.length
  const nothingLeft = complete && totals.cases === 0 && !filtered

  // A decision can shrink a filtered list while the URL keeps its offset: Previous then steps back to the last page that still has rows.
  const lastPageOffset = page ? Math.max(0, Math.floor((page.total_groups - 1) / filters.limit) * filters.limit) : 0

  // Each tab copies the days it shows; void days never.
  const copyItems = tab === 'todo'
    ? cases.map((c) => ({ group: c.group, dayIds: c.days.map((d) => d.id) }))
    : filed.map((g) => ({ group: g, dayIds: g.days.filter((d) => d.status !== 'void' && shownStatuses.includes(d.status)).map((d) => d.id) })).filter((i) => i.dayIds.length > 0)
  async function bulkCopy() {
    try { await copySevenDayBulk(copyItems, today); toast.success('Copied') } catch { toast.error("Couldn't copy. Try again.") }
  }
  // "Confirm today" holds more than one send takes, and its ticks are still the ones it started with.
  const confirmable = lists.confirm.filter((c) => !c.tooMany)
  const confirmCapped = defaultOn.size > 0 && confirmable.length > defaultOn.size && confirmable.every((c) => isOn(c) === defaultOn.has(c.key))

  // Below md the header's controls and "Copy all" are one menu.
  const pageItems: RowMenuItem[] = [
    { key: 'summary', label: 'Monthly summary', href: `/dashboard/reports/securityassistant/${clientKind}/seven-day-duty/summary` },
    { key: 'payroll', label: 'Payroll list', onSelect: () => setPayrollOpen(true) },
    ...(rights.canDecide ? [{ key: 'approvals', label: 'All waiting for approval', href: '/dashboard/reports/securityassistant/seven-day-approvals' }] : []),
    { key: 'copy', label: 'Copy all on this page', disabled: copyItems.length === 0, onSelect: () => void bulkCopy() },
  ]
  const advanceDecide = (a: SevenDayAdvance, result: Exclude<DecideOutcome, 'reopen'>) => setDecide({ target: { kind: 'advance', request: a }, outcome: result })

  // The rows drawn now: the linked case's and the filed list's. One case can stand in both, and a tick in one must not change the other.
  const rowRules = { rights, viewerId, siteFilter: filters.detachment, saSites }
  const drawnRow = (place: 'link' | 'list', group: SevenDayGroup, status: SevenDayStatus, highlighted: boolean) => ({
    key: `${place}:${group.guard_id}:${group.streak_start}:${status}:${filters.detachment}:${saSites ? `[${saSites.join('+')}]` : '-'}:${group.days.map((d) => `${d.id}.${d.version}.${d.status}`).join(',')}`,
    group, status, highlighted,
  })
  const linkedRows = caseRequested && linked ? SECTION_ORDER.filter((s) => linked.days.some((d) => d.status === s)).map((s) => drawnRow('link', linked, s, true)) : []
  const filedRows = tab === 'filed' && page
    ? filed.flatMap((g) => shownStatuses.filter((s) => g.days.some((d) => d.status === s))
      .map((s) => drawnRow('list', g, s, linked?.days.some((d) => g.days.some((x) => x.id === d.id)) ?? false)))
    : []

  // Each row's ticks and open day list live here, above the layout. Kept only while the row is drawn: after a filter, page, tab or data change it
  // starts from the default ticks again; a change of layout draws the same rows.
  const [rowStates, setRowStates] = useState<ReadonlyMap<string, FiledRowState>>(new Map())
  const drawnStates = new Map([...linkedRows, ...filedRows].map((r) => [r.key, rowStates.get(r.key) ?? filedRowStart({ ...rowRules, group: r.group, status: r.status })]))
  if (drawnStates.size !== rowStates.size || [...drawnStates.keys()].some((k) => !rowStates.has(k))) setRowStates(drawnStates)

  const rowFor = (row: ReturnType<typeof drawnRow>, rowLayout: PageLayout) => (
    <StreakGroupRow key={row.key} {...rowRules} layout={rowLayout} group={row.group} status={row.status} highlighted={row.highlighted}
      fileSites={fileSites} busy={running !== null} actions={actions}
      state={drawnStates.get(row.key)!} onState={(next) => setRowStates((m) => new Map(m).set(row.key, next))} />
  )
  const tabButton = (value: Tab, label: string, count: number | null) => (
    <Button type="button" className={TAP_MD} variant={tab === value ? 'default' : 'outline'} aria-pressed={tab === value} onClick={() => chooseTab(value)}>
      {count === null ? label : `${label} ${count}`}
    </Button>
  )

  return (
    <div className="space-y-4">
      {caseRequested && linked && (
        <div role="status" className="rounded-lg border bg-info-bg p-3 text-sm text-info-fg">
          <p className="mb-2 font-medium">Shown from a link</p>
          {/* Always cards: the banner is one case, not a list. */}
          <ul className={cn('space-y-2', layout === 'phone' && 'max-w-2xl')}>{linkedRows.map((r) => rowFor(r, 'phone'))}</ul>
        </div>
      )}
      {caseRequested && !linked && !loadError && (props.linkedLoadFailed
        ? <p role="status" className="rounded-lg border p-3 text-sm">Couldn't load this case — reload and try again.</p>
        : <p role="status" className="rounded-lg border p-3 text-sm">This case is not available to you, or it no longer exists.</p>)}

      <div className="flex flex-wrap items-center gap-2">
        <div className="flex gap-2" role="group" aria-label="Which list">
          {tabButton('todo', 'To do', complete ? totals.cases : null)}
          {tabButton('filed', 'Filed', page ? page.total_groups : null)}
        </div>
        <div ref={pageMenu} className="ml-auto md:hidden"><RowMenu who="this page" items={pageItems} /></div>
      </div>

      {outcome && <FileOutcomeNotice outcome={outcome} onDismiss={dismiss} />}

      {/* Below md the button, the layout switch and Clear come first and the unfolded filters follow (`order-last`); from md the fields are a row of their own. */}
      <div className="flex flex-wrap items-center gap-x-2 gap-y-4 text-sm md:gap-x-3">
        <Button type="button" variant="outline" className={`${TAP_MD} gap-1 px-2.5 has-[>svg]:px-2.5 md:hidden`} aria-expanded={filtersOpen} aria-controls={`${fieldsId} ${toggleId}`} onClick={() => setFiltersOpen((v) => !v)}>
          Filters ({filterCount}) {filtersOpen ? <ChevronUp aria-hidden="true" /> : <ChevronDown aria-hidden="true" />}
        </Button>
        <div className="md:order-last"><LayoutSwitch value={layout} onChange={setLayout} /></div>
        <div id={fieldsId} className={`${filtersOpen ? 'grid' : 'hidden md:grid'} order-last w-full gap-3 sm:grid-cols-2 md:order-none lg:grid-cols-4 ${pending ? 'opacity-60' : ''}`}>
          {tab === 'filed' && (
            <select aria-label="Status" value={filters.status} onChange={(e) => navigate({ status: e.target.value || null, offset: null })} className={`${TAP_SELECT_MD} rounded-lg border px-3 py-2 text-base md:text-sm`}>
              <option value="">All statuses</option>
              {FILED_STATUSES.map((s) => <option key={s} value={s}>{SECTION_TITLES[s]}</option>)}
            </select>
          )}
          {props.canFilterBySa && (
            <select aria-label="Security Assistant" value={filters.sa} onChange={(e) => navigate({ sa: e.target.value || null, offset: null })} className={`${TAP_SELECT_MD} rounded-lg border px-3 py-2 text-base md:text-sm`}>
              <option value="">All Security Assistants</option>
              {props.saOptions.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
            </select>
          )}
          <DetachmentPicker name="detachment" defaultValue={filters.detachment} defaultLabel={filters.detachmentName} placeholder="Filter by detachment…" onChange={(d) => navigate({ detachment: d?.id ?? null, offset: null })} />
          <input type="search" aria-label="Search guard" value={draft} onChange={(e) => setDraft(e.target.value)} placeholder="Search guard name or code…" className={`${TAP_MD} rounded-lg border px-3 py-2 text-base md:text-sm`} />
        </div>
        <label id={toggleId} className={`${TAP_MD} ${filtersOpen ? 'inline-flex' : 'hidden md:inline-flex'} order-last items-center gap-2 md:order-none`}>
          {tab === 'todo'
            ? <><input type="checkbox" checked={filters.overdueOnly} onChange={(e) => navigate({ overdue: e.target.checked ? '1' : null, offset: null })} /> Overdue only</>
            : <><input type="checkbox" checked={showVoid} onChange={(e) => navigate({ void: e.target.checked ? '1' : null, offset: null })} /> Show void</>}
        </label>
        {(filtered || (tab === 'filed' && filters.showVoid)) && <Button type="button" variant="ghost" className={TAP_MD} onClick={clearFilters}>Clear filters</Button>}
        <Button type="button" variant="outline" className={`${TAP_MD} ml-auto hidden md:inline-flex`} disabled={copyItems.length === 0} onClick={bulkCopy}>Copy all on this page</Button>
      </div>

      {tab === 'todo' ? (
        <div className="space-y-4">
          {(openError || !open) && (
            <>
              <LoadFailedAlert what="the to-do list" />
              {openError && <p role="status" className="text-sm text-muted-foreground">{openError}</p>}
            </>
          )}
          {!openError && open?.truncated && <p role="status" className="rounded-lg border p-3 text-sm">Not all cases could be loaded. Pick a store or an SA to see the rest.</p>}
          {complete && totals.cases > 0 && <p className="text-sm text-muted-foreground">{plural(totals.cases, 'case')}, {plural(totals.days, 'day')}</p>}
          {complete && totals.cases === 0 && filtered && <EmptyState kind="no-match" message="Nothing matches these filters." onClearFilters={clearFilters} />}
          {nothingLeft && !requestWaiting && !requestsCut && <p className="text-sm">All done for today.</p>}
          <ToDoList layout={layout} lists={lists} canFile={rights.canSubmit} running={running} isOn={isOn} confirmCapped={confirmCapped} onTick={onTick} onConfirm={confirmSame} onGiveMany={giveReason} actions={rowActions} />
          <DutyStreakWarningPanel
            rows={props.dutyWarnings} rowsFailed={props.warningsLoadFailed} advance={advance} advanceTotal={open?.advanceTotal ?? 0} fileSites={fileSites}
            requestedGuards={requestedGuards} rights={rights} viewerId={viewerId}
            emptyText={props.warningsLoadFailed ? "Couldn't load — this is not a zero." : 'No guards approaching the 7th-day threshold.'}
            open={comingOpen ?? (nothingLeft && requestWaiting)} onToggle={() => setComingOpen(!(comingOpen ?? (nothingLeft && requestWaiting)))}
            jump={jump} onJumped={jumped}
            onRequest={(r) => setSubmit({ kind: 'advance', guardId: r.guardId, guardName: r.guardName, latestWorkDate: r.latestWorkDate, detachmentName: r.detachmentName })}
            onResubmit={(request) => setSubmit({ kind: 'resubmit', request })}
            onDecide={advanceDecide}
          />
        </div>
      ) : (
        <div className="space-y-4">
          {loadError && (
            <>
              <LoadFailedAlert what="the filed 7th-day cases" />
              <p role="status" className="text-sm text-muted-foreground">{loadError}</p>
            </>
          )}
          {page && (filedRows.length === 0
            ? filtered ? <EmptyState kind="no-match" message="Nothing matches these filters." onClearFilters={clearFilters} /> : <p className="text-sm text-muted-foreground">Nothing here.</p>
            : layout === 'phone' ? <ul className="max-w-2xl space-y-2">{filedRows.map((r) => rowFor(r, 'phone'))}</ul>
              : (
                <PinnedTable
                  label="Filed cases"
                  head={(
                    <>
                      <th scope="col" className={cn(PIN_LEFT, NAME_COL, 'p-2 font-medium')}>Guard</th>
                      <th scope="col" className="p-2 font-medium">Days and site</th>
                      <th scope="col" className="p-2 font-medium">Reason</th>
                      <th scope="col" className={cn(PIN_RIGHT, ACTION_COL, 'p-2 text-right font-medium')}>Action</th>
                    </>
                  )}
                >
                  {filedRows.map((r) => rowFor(r, 'laptop'))}
                </PinnedTable>
              ))}
          {page && (page.total_groups > filters.limit || filters.offset > 0) && (
            <div className="flex items-center gap-2">
              <Button type="button" variant="outline" className={TAP_MD} disabled={filters.offset <= 0} onClick={() => navigate({ offset: String(Math.max(0, Math.min(filters.offset - filters.limit, lastPageOffset))) })}>Previous</Button>
              <span className="text-sm text-muted-foreground">{filters.offset >= page.total_groups ? '0' : `${filters.offset + 1}–${Math.min(filters.offset + filters.limit, page.total_groups)}`} of {page.total_groups}</span>
              <Button type="button" variant="outline" className={TAP_MD} disabled={filters.offset + filters.limit >= page.total_groups} onClick={() => navigate({ offset: String(filters.offset + filters.limit) })}>Next</Button>
            </div>
          )}
        </div>
      )}

      <PayrollListDialog clientKind={clientKind} {...props.payroll} open={payrollOpen} onOpenChange={setPayrollOpen}
        returnFocus={() => pageMenu.current?.querySelector('button')?.focus()} />
      {submit && <SubmitDialog target={submit} sending={running !== null} onFile={(items) => send(items, 'form')} onClose={() => setSubmit(null)} onDone={onDone} />}
      {decide && <DecideDialog target={decide.target} outcome={decide.outcome} onClose={() => setDecide(null)} onDone={onDone} />}
      {history && <HistoryDrawer group={history} legacy={legacy} legacyLoadFailed={props.legacyLoadFailed} onClose={() => setHistory(null)} />}
    </div>
  )
}
