'use client'

// "Coming up, day 5 or 6": guards on their 5th or 6th straight duty day, folded. An SA files an advance request for the guard's expected day 7
// ("Request ahead"); the open advance requests are listed below with Resubmit (SA, when returned) and Approve / Return / Reject (approver, never
// on their own request). Both of an SA's buttons show only at a site they may file for.
import { useEffect, useMemo, useRef, useState } from 'react'
import Link from 'next/link'
import { Button } from '@/components/ui/button'
import { Panel } from '@/components/ui/panel'
import { StatusChip } from '@/components/ui/status-chip'
import { PhtDate } from '@/components/datetime/PhtDate'
import { exportRowsToXlsx } from '@/lib/export-xlsx'
import type { DutyStreakWarning } from '@/components/reports/NonComplianceDashboard'
import type { SevenDayRights } from '@/lib/seven-day/rights'
import type { SevenDayAdvance } from '@/lib/seven-day/types'
import { TAP_MD } from '@/lib/ui/tap-target'
import { AdvanceRequestRow } from './AdvanceRequestRow'
import type { DecideOutcome } from './DecideDialog'

const FIRST_ROWS = 10

export function DutyStreakWarningPanel({ rows, rowsFailed, advance, advanceTotal, fileSites, requestedGuards, rights, viewerId, emptyText, open, onToggle, jump, onJumped, onRequest, onResubmit, onDecide }: {
  rows: DutyStreakWarning[]
  /** The day 5-6 read failed: the header shows no number. */
  rowsFailed: boolean
  /** Null = the read that carries the requests failed. */
  advance: SevenDayAdvance[] | null
  /** All open requests; more than `advance` holds = the list is cut. */
  advanceTotal: number
  /** Where the viewer may file (null = no limit). */
  fileSites: string[] | null
  /** Guards an advance request was just filed for (the list has not re-read yet). */
  requestedGuards: ReadonlySet<string>
  rights: SevenDayRights
  viewerId: string
  emptyText: string
  open: boolean
  onToggle: () => void
  /** A `#coming-up` link brought the viewer here: scroll to the block once. */
  jump: boolean
  onJumped: () => void
  onRequest: (row: DutyStreakWarning) => void
  onResubmit: (request: SevenDayAdvance) => void
  onDecide: (request: SevenDayAdvance, outcome: Exclude<DecideOutcome, 'reopen'>) => void
}) {
  const [dayFilter, setDayFilter] = useState<5 | 6 | null>(null)
  const [all, setAll] = useState(false)
  const anchor = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (!jump) return
    anchor.current?.scrollIntoView?.({ block: 'start' })
    onJumped()
  }, [jump, onJumped])
  const filtered = useMemo(() => (dayFilter ? rows.filter((r) => r.currentStreak === dayFilter) : rows), [rows, dayFilter])
  const shown = all ? filtered : filtered.slice(0, FIRST_ROWS)
  const openFor = (guardId: string) => requestedGuards.has(guardId) || !!advance?.some((a) => a.guard_id === guardId)
  const mayFileAt = (detachmentId: string) => !fileSites || fileSites.includes(detachmentId)
  const cut = !!advance && advanceTotal > advance.length
  const waiting = (status: SevenDayAdvance['status']) => (cut ? 0 : advance?.filter((a) => a.status === status).length ?? 0)

  return (
    // the day-6 notice links here (#coming-up)
    <div id="coming-up" ref={anchor} className="scroll-mt-20">
      <Panel
        title={
          <button type="button" aria-expanded={open} onClick={onToggle} className={`${TAP_MD} flex w-full flex-wrap items-center gap-2 text-left`}>
            <span>Coming up, day 5 or 6</span>
            {!rowsFailed && <span className="text-sm font-normal text-muted-foreground">{rows.length}</span>}
            {waiting('returned') > 0 && <StatusChip tone="warning">Returned {waiting('returned')}</StatusChip>}
            {waiting('for_approval') > 0 && <StatusChip tone="info">For approval {waiting('for_approval')}</StatusChip>}
            <span className="text-sm font-normal text-link">{open ? 'Hide' : 'Show'}</span>
          </button>
        }
      >
        {open && (<>
        <div className="mb-2 flex flex-wrap items-center gap-2">
          <p className="mr-auto text-sm text-muted-foreground">Arrange a reliever, or ask for approval ahead.</p>
          {filtered.length > 0 && (
            <Button type="button" variant="outline" className={TAP_MD} onClick={() => exportRowsToXlsx(
              '7th-day-duty-warning', '7th-Day Duty Warning', ['Day', 'Last duty', 'Shift', 'Guard', 'Code', 'Detachment', 'SA'],
              filtered.map((r) => [`Day ${r.currentStreak}`, r.latestWorkDate, r.shift ?? '', r.guardName, r.guardCode ?? '', r.detachmentName, r.saName ?? '']),
            )}>Export Excel</Button>
          )}
        </div>
        <div className="mb-2 flex flex-wrap gap-2" role="group" aria-label="Day filter">
          {([null, 6, 5] as const).map((d) => (
            <Button key={d ?? 'all'} type="button" size="sm" className={TAP_MD} variant={dayFilter === d ? 'default' : 'outline'} aria-pressed={dayFilter === d} onClick={() => setDayFilter(d)}>
              {d === null ? 'All' : `${d}th day`}
            </Button>
          ))}
        </div>
        {rows.length === 0 ? <p className="py-4 text-sm text-muted-foreground">{emptyText}</p> : (
          <ul className="divide-y">
            {shown.map((r) => (
              <li key={r.guardId} className="flex flex-wrap items-center gap-x-3 gap-y-1 py-2 text-sm">
                <StatusChip tone={r.currentStreak === 6 ? 'danger' : 'warning'} icon="attention">Day {r.currentStreak}</StatusChip>
                <Link href={`/dashboard/employees/${r.guardId}/deviations`} className={`${TAP_MD} font-medium break-words hover:underline`}>{r.guardName}</Link>
                {r.guardCode && <span className="text-xs text-muted-foreground">{r.guardCode}</span>}
                <span className="text-muted-foreground break-words">{r.detachmentName}</span>
                <span className="text-muted-foreground">last duty <PhtDate ymd={r.latestWorkDate} />{r.shift ? ` · ${r.shift}` : ''}</span>
                <Link href={`/dashboard/employees/${r.guardId}/consecutive-duty?around=${r.latestWorkDate}`} className={`${TAP_MD} text-link hover:underline`}>View</Link>
                {rights.canSubmit && advance && mayFileAt(r.detachmentId) && !openFor(r.guardId) && <Button type="button" variant="outline" className={`${TAP_MD} ml-auto`} onClick={() => onRequest(r)}>Request ahead</Button>}
              </li>
            ))}
          </ul>
        )}
        {filtered.length > FIRST_ROWS && (
          <Button type="button" variant="ghost" className={TAP_MD} onClick={() => setAll((v) => !v)}>{all ? 'Show fewer' : `Show all (${filtered.length})`}</Button>
        )}

        {!advance && <p role="status" className="mt-4 text-sm text-muted-foreground">The advance requests could not be loaded.</p>}
        {advance && advance.length > 0 && (
          <div className="mt-4 space-y-2">
            <h3 className="text-sm font-semibold">Advance requests</h3>
            <ul className="space-y-2">
              {advance.map((a) => <AdvanceRequestRow key={a.id} request={a} rights={rights} viewerId={viewerId} onResubmit={mayFileAt(a.detachment_id) ? onResubmit : undefined} onDecide={onDecide} />)}
            </ul>
          </div>
        )}
        {cut && advance && (
          <p role="status" className="mt-2 text-sm text-muted-foreground">Showing {advance.length} of {advanceTotal} advance requests. Use the filters above to reach the rest; a guard listed under Request ahead may already have one that is not shown.</p>
        )}
        </>)}
      </Panel>
    </div>
  )
}
