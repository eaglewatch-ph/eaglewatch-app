'use client'

// "7th-Day Approvals" (issue #393): both clients' cases by status and by Security Assistant, with bulk approve and return. The server sends the whole lists,
// so the SA, client, guard and view filters run here and are only mirrored into the URL; the month is read by the server. Everything about
// Waiting comes from the approval list, every other status from the overview read: no number mixes the two.
import { useId, useMemo, useState } from 'react'
import { ChevronDown, ChevronUp } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Checkbox } from '@/components/ui/checkbox'
import { StatusChip } from '@/components/ui/status-chip'
import { EmptyState } from '@/components/ui/empty-state'
import { LoadFailedAlert } from '@/components/ui/load-failed-alert'
import { LayoutSwitch } from '@/components/ui/layout-switch'
import type { DeviationActionRecord } from '@/components/reports/NonComplianceDashboard'
import { APPROVAL_CLIENTS, type SevenDayApprovalList } from '@/lib/seven-day/approvals'
import {
  buildOverview, countBySa, sasOfSite, waitingCases,
  type OverviewCase, type OverviewDuty, type OverviewStatus,
} from '@/lib/seven-day/overview'
import type { SevenDayRights } from '@/lib/seven-day/rights'
import type { SummaryRef } from '@/lib/seven-day/summary'
import { SEVEN_DAY_MAX_BULK_CASES, type SevenDayAdvance, type SevenDayClientKind, type SevenDayDay, type SevenDayGroup } from '@/lib/seven-day/types'
import type { PageLayout } from '@/lib/ui/page-layout'
import { TAP_ICON_MD, TAP_MD, TAP_SELECT_MD } from '@/lib/ui/tap-target'
import { usePageLayout } from '@/lib/ui/use-page-layout'
import { cn } from '@/lib/utils'
import { AdvanceRequestRow } from './AdvanceRequestRow'
import { DecideDialog, type DecideOutcome, type DecideTarget } from './DecideDialog'
import { HistoryDrawer } from './HistoryDrawer'
import { ApprovalCaseRow, type ApprovalCaseRowProps } from './approvals/ApprovalCaseRow'
import { BulkApproveDialog } from './approvals/BulkApproveDialog'
import { BulkBar, BulkOutcomeNotice } from './approvals/BulkBar'
import { BulkReturnDialog } from './approvals/BulkReturnDialog'
import { OverviewCaseList } from './approvals/OverviewCaseList'
import { SaTable } from './approvals/SaTable'
import { StatusTotals } from './approvals/StatusTotals'
import { casesAtSa, groupBySa, groupCaseKey, matchesGuard, plural, saTick, VIEW_LABELS, waitedText, waitingRows, type SaGroup, type Ticks, type WaitingRow } from './approvals/model'
import { useApprovalFilters } from './approvals/use-approval-filters'
import { useBulkApprove } from './approvals/use-bulk-approve'
import { ACTION_COL, NAME_COL, PIN_LEFT, PIN_RIGHT, PinnedTable } from './case-list/PinnedTable'
import { CLIENT_LABELS, guardLabel } from './helpers'
import { usePaintedWrites } from './use-painted-writes'

export type SevenDayApprovalsProps = {
  viewerId: string
  rights: SevenDayRights
  /** Null with `loadError`: a failed read is never an empty list. */
  list: SevenDayApprovalList | null
  loadError: string | null
  legacy: Record<string, DeviationActionRecord[]>
  legacyLoadFailed: boolean
  /** The days with no reason yet, returned, and (for `month`) approved and rejected. Null = not read: never shown as zero. */
  overview: OverviewDuty[] | null
  /** Each site's current SAs, as entries. Null = not read. */
  sasBySite: [string, SummaryRef[]][] | null
  month: string
  months: string[]
  /** Today in PHT, from the server: waits are counted against it. */
  today: string
  /** The layout the server drew (the person's saved choice, else the device's). */
  initialLayout: PageLayout
}

const MENU_NOTE = 'The number in the menu counts days and advance requests, so it can be higher than the number of cases.'
const CASE_NOTE = "A case is one guard's straight duty, counted once at each stage its days are in."

export default function SevenDayApprovals({ viewerId, rights, list, loadError, legacy, legacyLoadFailed, overview, sasBySite, month, months, today, initialLayout }: SevenDayApprovalsProps) {
  const { paint, paintAdvance, onDone } = usePaintedWrites(list)
  const { filters, setFilter, pickedMonth, pickMonth, monthPending } = useApprovalFilters(month)
  const [decide, setDecide] = useState<{ target: DecideTarget; outcome: DecideOutcome } | null>(null)
  const [history, setHistory] = useState<SevenDayGroup | null>(null)
  /** Cases with "Choose days" open, by case key: a case shown under two SAs shares it, so neither copy keeps a bulk tick. */
  const [choosing, setChoosing] = useState<Record<string, Ticks>>({})
  const [layout, setLayout] = usePageLayout(initialLayout)
  // Below md the filters sit behind a "Filters (N)" button. Hidden, not unmounted.
  const [filtersOpen, setFiltersOpen] = useState(false)
  const fieldsId = useId()

  const sasOk = sasBySite !== null
  const sasMap = useMemo(() => new Map(sasBySite ?? []), [sasBySite])
  // A decided day is painted with its new status, so it leaves the list at once.
  const waiting = useMemo(() => (list?.rows ?? []).map((r) => ({ ...r, group: paint(r.group) })).filter((r) => r.group.days.some((d) => d.status === 'for_approval')), [list, paint])
  const waitingAdvance = useMemo(() => (list?.advance ?? []).map(paintAdvance).filter((a) => a.status === 'for_approval'), [list, paintAdvance])
  const groups = useMemo(() => new Map(waiting.map(({ group }) => [groupCaseKey(group), group])), [waiting])
  const allWaiting = useMemo(() => waitingCases(waiting, sasMap), [waiting, sasMap])
  const allOverview = useMemo(() => buildOverview(overview ?? [], sasMap), [overview, sasMap])

  // Client and guard apply to everything; the SA filter to the totals and the list, so the table keeps every SA.
  const matchesCase = (c: OverviewCase) => matchesGuard(filters, c.client, [c.guardName, c.guardCode, c.guardFullName])
  const baseWaiting = allWaiting.filter(matchesCase)
  const baseOverview = allOverview.filter(matchesCase)
  const baseAdvance = waitingAdvance.filter((a) => matchesGuard(filters, a.client_kind, [a.guard_full_name, a.guard_code]))
  const advanceSas = (a: SevenDayAdvance) => sasOfSite(sasMap, a.detachment_id)

  const saRows = sasOk ? countBySa(baseWaiting, baseOverview) : []
  const knownSas = new Map<string, SummaryRef>(sasOk
    ? [...countBySa(allWaiting, allOverview).map((r) => r.sa), ...waitingAdvance.flatMap(advanceSas)].map((s) => [s.id, s])
    : [])
  const sa = knownSas.has(filters.sa) ? filters.sa : ''
  const options = new Map<string, SummaryRef>([...saRows.map((r) => r.sa), ...(sasOk ? baseAdvance.flatMap(advanceSas) : [])].map((s) => [s.id, s]))
  if (sa) options.set(sa, knownSas.get(sa)!)
  const saOptions = [...options.values()].sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id))

  const view = filters.view
  const filtered = !!(sa || filters.client || filters.q.trim())
  const clearFilters = () => setFilter({ sa: '', client: '', q: '' })
  const filterCount = [sa, filters.client, filters.q.trim()].filter(Boolean).length

  const atSaWaiting = casesAtSa(baseWaiting, sa)
  const atSaOverview = casesAtSa(baseOverview, sa)
  const of = (status: OverviewStatus) => atSaOverview.filter((c) => c.status === status)

  const rows = waitingRows(atSaWaiting, groups)
  const advance = baseAdvance.filter((a) => !sa || advanceSas(a).some((s) => s.id === sa))
  // `rows` come longest wait first, so the SA with the oldest wait is met first.
  const rowGroups = groupBySa(rows, (r) => r.sas, sa, sasOk, 'seen')
  const rowId = (group: SaGroup<WaitingRow>, row: WaitingRow) => `${group.sa?.id ?? 'all'}|${row.caseKey}`

  // The bulk bar works on the rows on screen only.
  const bulkRows = view === 'for_approval' && rights.canDecide ? rowGroups.flatMap((g) => g.items) : []
  const excluded = new Set(Object.keys(choosing))
  const bulk = useBulkApprove({ rows: bulkRows, viewerId, excluded, onDone })
  const listed = new Set(view === 'for_approval' ? rows.map((r) => r.caseKey) : [])

  const openDecide = (target: DecideTarget, outcome: DecideOutcome) => {
    bulk.dismissOutcome()
    setDecide({ target, outcome })
  }
  const advanceDecide = (request: SevenDayAdvance, outcome: Exclude<DecideOutcome, 'reopen'>) => openDecide({ kind: 'advance', request }, outcome)

  const caseProps = (group: SaGroup<WaitingRow>, row: WaitingRow): ApprovalCaseRowProps => {
    return {
      layout,
      row,
      alsoUnder: group.sa ? row.sas.filter((s) => s.id !== group.sa!.id).map((s) => s.name).join(', ') : '',
      viewerId,
      canDecide: rights.canDecide,
      today,
      ticks: bulk.ticks,
      onTick: bulk.tick,
      chosen: choosing[row.caseKey] ?? null,
      onChoose: (next) => setChoosing((c) => {
        const copy = { ...c }
        if (next) copy[row.caseKey] = next
        else delete copy[row.caseKey]
        return copy
      }),
      refusal: bulk.outcome?.refused.find((r) => r.caseKey === row.caseKey)?.error,
      onDecide: (days: SevenDayDay[], outcome) => openDecide({ kind: 'days', days, guardName: guardLabel(row.group) }, outcome),
      onHistory: () => setHistory(row.group),
    }
  }

  function saHeading(group: SaGroup<WaitingRow>, sa: SummaryRef) {
    const all = rights.canDecide ? saTick(group.items, bulk.selection, bulk.ticks, viewerId, excluded) : null
    // The first row has waited longest.
    const oldest = group.items[0].waitingSince
    return (
      <div>
        <div className="flex flex-wrap items-center gap-x-3">
          <h3 className="min-w-0 break-words text-sm font-semibold">
            {sa.name}
            <span className="font-normal text-muted-foreground"> · {plural(group.items.length, 'case')}{oldest ? `, oldest ${waitedText(oldest, today)}` : ''}</span>
          </h3>
          {all && (
            <label className={`${TAP_ICON_MD} inline-flex shrink-0 items-center gap-2 text-sm`}>
              <Checkbox aria-label={`Tick all cases of ${sa.name}`} checked={all.state} disabled={!all.add.length && all.state === false}
                onCheckedChange={() => bulk.tick(all.add.length ? all.add : all.days, all.add.length > 0)} />
              Tick all
            </label>
          )}
        </div>
        {all?.limited && <p className="text-sm text-muted-foreground">One approval takes up to {SEVEN_DAY_MAX_BULK_CASES} cases. Approve the ticked ones, then tick the rest.</p>}
      </div>
    )
  }

  const hiddenAdvance = !!list && list.advanceForApproval > list.advance.length
  const nothingWaiting = waiting.length === 0 && waitingAdvance.length === 0 && !hiddenAdvance && !list?.truncated

  function waitingView() {
    if (!list) return <p className="text-sm text-muted-foreground">The cases waiting for a decision are not available.</p>
    if (nothingWaiting) return <EmptyState kind="nothing-yet" message="Nothing is waiting for a decision." />
    if (filtered && rows.length === 0 && advance.length === 0) return <EmptyState kind="no-match" message="Nothing matches these filters." onClearFilters={clearFilters} />
    return (
      <>
        <section aria-label="Duty cases" className="space-y-4">
          <div>
            <h2 className="text-base font-semibold">Duty cases</h2>
            <p className="hidden text-sm text-muted-foreground md:block">{MENU_NOTE}</p>
          </div>
          {rows.length === 0 && <p className="text-sm text-muted-foreground">No duty cases to show.</p>}
          {rowGroups.map((g) => (
            <div key={g.sa?.id ?? 'all'} className="space-y-2">
              {g.sa && saHeading(g, g.sa)}
              {layout === 'laptop' ? (
                <PinnedTable
                  label={g.sa ? `Duty cases of ${g.sa.name}` : 'All duty cases'}
                  head={(
                    <>
                      <th scope="col" className={cn(PIN_LEFT, NAME_COL, 'p-2 font-medium')}>{rights.canDecide && <span className="sr-only">Tick, </span>}Guard</th>
                      <th scope="col" className="p-2 font-medium">Site and dates</th>
                      <th scope="col" className="p-2 font-medium">Reason</th>
                      <th scope="col" className={cn(PIN_RIGHT, ACTION_COL, 'p-2 text-right font-medium')}>Decide</th>
                    </>
                  )}
                >
                  {g.items.map((r) => <ApprovalCaseRow key={rowId(g, r)} {...caseProps(g, r)} />)}
                </PinnedTable>
              ) : (
                <ul className="max-w-2xl space-y-2">
                  {g.items.map((r) => <ApprovalCaseRow key={rowId(g, r)} {...caseProps(g, r)} />)}
                </ul>
              )}
            </div>
          ))}
        </section>
        <section aria-label="Advance requests" className="space-y-2">
          <h2 className="text-base font-semibold">Advance requests<span className="ml-2 text-sm font-normal text-muted-foreground">{advance.length}</span></h2>
          {advance.length === 0 ? <p className="text-sm text-muted-foreground">No advance requests to show.</p> : (
            <ul className={cn('space-y-2', layout === 'phone' && 'max-w-2xl')}>
              {advance.map((a) => (
                <AdvanceRequestRow key={a.id} request={a} rights={rights} viewerId={viewerId} onDecide={advanceDecide}
                  chip={<StatusChip tone="neutral">{CLIENT_LABELS[a.client_kind]}</StatusChip>} />
              ))}
            </ul>
          )}
        </section>
        <p className="text-sm text-muted-foreground md:hidden">{MENU_NOTE}</p>
      </>
    )
  }

  function overviewView(status: OverviewStatus) {
    if (!overview) return <p className="text-sm text-muted-foreground">These cases are not available.</p>
    const cases = of(status)
    if (cases.length === 0) {
      return filtered
        ? <EmptyState kind="no-match" message="Nothing matches these filters." onClearFilters={clearFilters} />
        : <EmptyState kind="nothing-yet" message={`No cases under "${VIEW_LABELS[status]}".`} />
    }
    return <OverviewCaseList layout={layout} groups={groupBySa(cases, (c) => c.sas, sa, sasOk)} status={status} />
  }

  return (
    <div className="space-y-4">
      {!list && (
        <div className="space-y-2">
          <LoadFailedAlert what="the 7th-day approvals list" />
          {loadError && <p role="status" className="text-sm text-muted-foreground">{loadError}</p>}
        </div>
      )}
      {!overview && <LoadFailedAlert what="the 7th-day duty totals" />}
      {!sasOk && (
        <div className="space-y-2">
          <LoadFailedAlert what="the SA names" />
          <p className="text-sm text-muted-foreground">Until then the cases are not grouped or filtered by Security Assistant.</p>
        </div>
      )}

      <StatusTotals
        view={view} onView={(next) => setFilter({ view: next })}
        waiting={list ? { cases: atSaWaiting.length, days: atSaWaiting.reduce((n, c) => n + c.days.length, 0) } : null}
        truncated={!!list?.truncated}
        others={overview ? { pending_sa: of('pending_sa').length, returned: of('returned').length, approved: of('approved').length, rejected: of('rejected').length } : null}
        month={month} months={months} pickedMonth={pickedMonth} onMonth={pickMonth} monthPending={monthPending}
      />
      <p className="hidden text-xs text-muted-foreground md:block">{CASE_NOTE}</p>

      {/* Below md "Filters (N)" and the layout switch share a line and the unfolded filters follow; from md the filters are always shown. */}
      <div className="flex flex-wrap items-center gap-2">
        <Button type="button" variant="outline" className={`${TAP_MD} gap-1 px-2.5 has-[>svg]:px-2.5 md:hidden`} aria-expanded={filtersOpen} aria-controls={fieldsId} onClick={() => setFiltersOpen((v) => !v)}>
          Filters ({filterCount}) {filtersOpen ? <ChevronUp aria-hidden="true" /> : <ChevronDown aria-hidden="true" />}
        </Button>
        <div className="md:order-last md:ml-auto"><LayoutSwitch value={layout} onChange={setLayout} /></div>
        <div id={fieldsId} className={cn(filtersOpen ? 'grid' : 'hidden md:grid', 'order-last w-full gap-3 sm:grid-cols-2 md:order-none lg:w-auto lg:flex-1 lg:grid-cols-4')}>
          {sasOk && (
            <select aria-label="Security Assistant" value={sa} onChange={(e) => setFilter({ sa: e.target.value })} className={`${TAP_SELECT_MD} rounded-lg border px-3 py-2 text-base md:text-sm`}>
              <option value="">All SAs</option>
              {saOptions.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
            </select>
          )}
          <select aria-label="Client" value={filters.client} onChange={(e) => setFilter({ client: e.target.value as SevenDayClientKind | '' })} className={`${TAP_SELECT_MD} rounded-lg border px-3 py-2 text-base md:text-sm`}>
            <option value="">All clients</option>
            {APPROVAL_CLIENTS.map((c) => <option key={c} value={c}>{CLIENT_LABELS[c]}</option>)}
          </select>
          <input type="search" aria-label="Search guard" value={filters.q} onChange={(e) => setFilter({ q: e.target.value })} placeholder="Search guard name or code…" className={`${TAP_MD} rounded-lg border px-3 py-2 text-base md:text-sm`} />
          {filtered && <Button type="button" variant="ghost" className={`${TAP_MD} justify-self-start`} onClick={clearFilters}>Clear filters</Button>}
        </div>
      </div>

      {list?.truncated && <p role="status" className="text-sm text-muted-foreground">Not every case was read: the list may be incomplete or have changed. Reload the page, or decide some first.</p>}
      {hiddenAdvance && <p role="status" className="text-sm text-muted-foreground">Showing {list.advance.length} of {list.advanceForApproval} advance requests for approval. Open a client&apos;s 7th-Day Duty tab and use its filters to reach the rest.</p>}

      {sasOk && (
        <SaTable layout={layout} rows={saRows} chosen={sa} truncated={!!list?.truncated} listFailed={!list} totalsFailed={!overview} today={today}
          onOpen={(nextSa, nextView) => setFilter({ sa: nextSa, view: nextView })} />
      )}

      {/* The bulk bar is sticky: a control reached by the keyboard scrolls clear of it. */}
      <div className={cn('space-y-4', bulk.selection.length > 0 && '[&_a]:scroll-mb-32 [&_button]:scroll-mb-32 [&_input]:scroll-mb-32')}>
        {view === 'for_approval' ? waitingView() : overviewView(view)}
      </div>
      <p className="text-xs text-muted-foreground md:hidden">{CASE_NOTE}</p>

      {(bulk.outcome || bulk.selection.length > 0) && (
        <div className="sticky bottom-2 z-20 space-y-2">
          {bulk.outcome && <BulkOutcomeNotice outcome={bulk.outcome} listed={listed} onDismiss={bulk.dismissOutcome} />}
          {bulk.selection.length > 0 && <BulkBar selection={bulk.selection} onApprove={() => bulk.open('approve')} onReturn={() => bulk.open('return')} onClear={bulk.clear} />}
        </div>
      )}

      {bulk.frozen?.action === 'approve' && <BulkApproveDialog items={bulk.frozen.items} running={bulk.running} changed={bulk.changed} onConfirm={bulk.run} onClose={bulk.close} />}
      {bulk.frozen?.action === 'return' && <BulkReturnDialog items={bulk.frozen.items} note={bulk.note} setNote={bulk.setNote} running={bulk.running} changed={bulk.changed} error={bulk.frozen.error} onConfirm={bulk.run} onClose={bulk.close} />}
      {decide && <DecideDialog target={decide.target} outcome={decide.outcome} onClose={() => setDecide(null)} onDone={onDone} />}
      {history && <HistoryDrawer group={history} legacy={legacy} legacyLoadFailed={legacyLoadFailed} onClose={() => setHistory(null)} />}
    </div>
  )
}
