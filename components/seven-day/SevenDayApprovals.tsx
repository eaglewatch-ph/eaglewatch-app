'use client'

// "7th-Day Approvals" (issue #393): every case waiting for a decision, both clients, oldest first, with the tab's own row, dialog and history
// drawer. The list arrives whole from the server, so the client and guard filters run here and are only mirrored into the URL (shallow).
import { useMemo, useState } from 'react'
import { useSearchParams } from 'next/navigation'
import { Button } from '@/components/ui/button'
import { StatusChip } from '@/components/ui/status-chip'
import { EmptyState } from '@/components/ui/empty-state'
import { LoadFailedAlert } from '@/components/ui/load-failed-alert'
import type { DeviationActionRecord } from '@/components/reports/NonComplianceDashboard'
import { useUrlParams } from '@/lib/use-url-params'
import { APPROVAL_CLIENTS, type SevenDayApprovalList } from '@/lib/seven-day/approvals'
import type { SevenDayRights } from '@/lib/seven-day/rights'
import type { SevenDayAdvance, SevenDayClientKind, SevenDayGroup } from '@/lib/seven-day/types'
import { TAP_MD, TAP_SELECT_MD } from '@/lib/ui/tap-target'
import { AdvanceRequestRow } from './AdvanceRequestRow'
import { DecideDialog, type DecideOutcome, type DecideTarget } from './DecideDialog'
import { HistoryDrawer } from './HistoryDrawer'
import { StreakGroupRow, type RowActions } from './StreakGroupRow'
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
}

/** Justify belongs to days waiting on the SA, which this list never holds. */
const NO_JUSTIFY = () => {}

export default function SevenDayApprovals({ viewerId, rights, list, loadError, legacy, legacyLoadFailed }: SevenDayApprovalsProps) {
  const { paint, paintAdvance, onDone } = usePaintedWrites(list)
  const { writeParams } = useUrlParams()
  const params = useSearchParams()
  const [client, setClient] = useState<SevenDayClientKind | ''>(() => APPROVAL_CLIENTS.find((c) => c === params.get('client')) ?? '')
  const [search, setSearch] = useState(() => params.get('q') ?? '')
  const [decide, setDecide] = useState<{ target: DecideTarget; outcome: DecideOutcome } | null>(null)
  const [history, setHistory] = useState<SevenDayGroup | null>(null)

  const filter = (nextClient: SevenDayClientKind | '', nextSearch: string) => {
    setClient(nextClient)
    setSearch(nextSearch)
    writeParams((p) => {
      for (const [k, v] of [['client', nextClient], ['q', nextSearch]] as const) { if (v) p.set(k, v); else p.delete(k) }
    }, { shallow: true })
  }
  const clearFilters = () => filter('', '')

  // A decided row is painted with its new status, so it leaves the list at once.
  const waiting = useMemo(() => (list?.rows ?? []).map((r) => ({ ...r, group: paint(r.group) })).filter((r) => r.group.days.some((d) => d.status === 'for_approval')), [list, paint])
  const waitingAdvance = useMemo(() => (list?.advance ?? []).map(paintAdvance).filter((a) => a.status === 'for_approval'), [list, paintAdvance])

  const needle = search.trim().toLowerCase()
  const matches = (kind: SevenDayClientKind, texts: (string | null)[]) => (!client || kind === client) && (!needle || texts.some((t) => t?.toLowerCase().includes(needle)))
  const rows = waiting.filter(({ group }) => matches(group.client_kind, [group.guard_full_name, guardLabel(group), group.guard_code]))
  const advance = waitingAdvance.filter((a) => matches(a.client_kind, [a.guard_full_name, a.guard_code]))
  const filtered = !!(client || needle)
  // The menu number counts waiting days (not cases), so the heading shows both.
  const days = rows.reduce((n, r) => n + r.group.days.filter((d) => d.status === 'for_approval').length, 0)

  const actions: RowActions = {
    onJustify: NO_JUSTIFY,
    onDecide: (group, days, outcome) => setDecide({ target: { kind: 'days', days, guardName: guardLabel(group) }, outcome }),
    onHistory: setHistory,
  }
  const advanceDecide = (request: SevenDayAdvance, outcome: Exclude<DecideOutcome, 'reopen'>) => setDecide({ target: { kind: 'advance', request }, outcome })

  if (!list) {
    return (
      <div className="space-y-2">
        <LoadFailedAlert what="the 7th-day approvals list" />
        {loadError && <p role="status" className="text-sm text-muted-foreground">{loadError}</p>}
      </div>
    )
  }

  const hiddenAdvance = list.advanceForApproval > list.advance.length
  const nothingWaiting = waiting.length === 0 && waitingAdvance.length === 0 && !hiddenAdvance && !list.truncated

  return (
    <div className="space-y-4">
      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
        <select aria-label="Client" value={client} onChange={(e) => filter(e.target.value as SevenDayClientKind | '', search)} className={`${TAP_SELECT_MD} rounded-lg border px-3 py-2 text-base md:text-sm`}>
          <option value="">All clients</option>
          {APPROVAL_CLIENTS.map((c) => <option key={c} value={c}>{CLIENT_LABELS[c]}</option>)}
        </select>
        <input type="search" aria-label="Search guard" value={search} onChange={(e) => filter(client, e.target.value)} placeholder="Search guard name or code…" className={`${TAP_MD} rounded-lg border px-3 py-2 text-base md:text-sm`} />
        {filtered && <Button type="button" variant="ghost" className={`${TAP_MD} justify-self-start`} onClick={clearFilters}>Clear filters</Button>}
      </div>

      {list.truncated && <p role="status" className="text-sm text-muted-foreground">Showing {list.rows.length} of {list.totalGroups} duty cases, so some may be missing. Reload the page, or decide some first, to see the rest.</p>}
      {hiddenAdvance && <p role="status" className="text-sm text-muted-foreground">Showing {list.advance.length} of {list.advanceForApproval} advance requests for approval. Open a client&apos;s 7th-Day Duty tab and use its filters to reach the rest.</p>}

      {nothingWaiting ? <EmptyState kind="nothing-yet" message="Nothing is waiting for a decision." />
        : filtered && rows.length === 0 && advance.length === 0 ? <EmptyState kind="no-match" message="Nothing matches these filters." onClearFilters={clearFilters} />
        : (
          <>
            <section aria-label="Duty cases" className="space-y-2">
              <h2 className="text-base font-semibold">Duty cases<span className="ml-2 text-sm font-normal text-muted-foreground">{rows.length} {rows.length === 1 ? 'case' : 'cases'}, {days} {days === 1 ? 'day' : 'days'}</span></h2>
              <p className="text-sm text-muted-foreground">The number in the menu counts days and advance requests, so it can be higher than the number of cases.</p>
              {rows.length === 0 ? <p className="text-sm text-muted-foreground">No duty cases to show.</p> : (
                <ul className="space-y-2">
                  {rows.map((r) => (
                    <StreakGroupRow key={`${r.key}:${r.group.days.map((d) => `${d.id}.${d.version}.${d.status}`).join(',')}`}
                      group={r.group} status="for_approval" rights={rights} viewerId={viewerId} highlighted={false} siteFilter="" saSites={null} actions={actions}
                      clientLabel={CLIENT_LABELS[r.group.client_kind]} waitingSince={r.waitingSince ?? undefined} />
                  ))}
                </ul>
              )}
            </section>
            <section aria-label="Advance requests" className="space-y-2">
              <h2 className="text-base font-semibold">Advance requests<span className="ml-2 text-sm font-normal text-muted-foreground">{advance.length}</span></h2>
              {advance.length === 0 ? <p className="text-sm text-muted-foreground">No advance requests to show.</p> : (
                <ul className="space-y-2">
                  {advance.map((a) => (
                    <AdvanceRequestRow key={a.id} request={a} rights={rights} viewerId={viewerId} onDecide={advanceDecide}
                      chip={<StatusChip tone="neutral">{CLIENT_LABELS[a.client_kind]}</StatusChip>} />
                  ))}
                </ul>
              )}
            </section>
          </>
        )}

      {decide && <DecideDialog target={decide.target} outcome={decide.outcome} onClose={() => setDecide(null)} onDone={onDone} />}
      {history && <HistoryDrawer group={history} legacy={legacy} legacyLoadFailed={legacyLoadFailed} onClose={() => setHistory(null)} />}
    </div>
  )
}
