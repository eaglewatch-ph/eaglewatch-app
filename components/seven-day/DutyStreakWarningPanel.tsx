'use client'

// "Coming up — day 5–6": guards on their 5th or 6th straight duty day, moved here from Non-Compliance. An SA files an advance request for the
// guard's expected day 7 ("Request ahead"); the open advance requests are listed below with Resubmit (SA, when returned) and Approve / Return /
// Reject (approver, never on their own request).
import { useMemo, useState } from 'react'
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
import { ADVANCE_STATUS_LABELS } from './helpers'
import type { DecideOutcome } from './DecideDialog'

const FIRST_ROWS = 10

export function DutyStreakWarningPanel({ rows, advance, requestedGuards, rights, viewerId, emptyText, onRequest, onResubmit, onDecide }: {
  rows: DutyStreakWarning[]
  advance: SevenDayAdvance[]
  /** Guards an advance request was just filed for (the list has not re-read yet). */
  requestedGuards: ReadonlySet<string>
  rights: SevenDayRights
  viewerId: string
  emptyText: string
  onRequest: (row: DutyStreakWarning) => void
  onResubmit: (request: SevenDayAdvance) => void
  onDecide: (request: SevenDayAdvance, outcome: Exclude<DecideOutcome, 'reopen'>) => void
}) {
  const [dayFilter, setDayFilter] = useState<5 | 6 | null>(null)
  const [all, setAll] = useState(false)
  const filtered = useMemo(() => (dayFilter ? rows.filter((r) => r.currentStreak === dayFilter) : rows), [rows, dayFilter])
  const shown = all ? filtered : filtered.slice(0, FIRST_ROWS)
  const openFor = (guardId: string) => requestedGuards.has(guardId) || advance.some((a) => a.guard_id === guardId)

  return (
    // the day-6 notice links here (#coming-up)
    <div id="coming-up" className="scroll-mt-20">
      <Panel
        title={<>Coming up — day 5–6 <span className="text-sm font-normal text-muted-foreground">{rows.length}</span></>}
        actions={filtered.length > 0 ? (
          <Button type="button" variant="outline" className={TAP_MD} onClick={() => exportRowsToXlsx(
            '7th-day-duty-warning', '7th-Day Duty Warning', ['Day', 'Last duty', 'Shift', 'Guard', 'Code', 'Detachment', 'SA'],
            filtered.map((r) => [`Day ${r.currentStreak}`, r.latestWorkDate, r.shift ?? '', r.guardName, r.guardCode ?? '', r.detachmentName, r.saName ?? '']),
          )}>Export Excel</Button>
        ) : undefined}
      >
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
                {rights.canSubmit && !openFor(r.guardId) && <Button type="button" variant="outline" className={`${TAP_MD} ml-auto`} onClick={() => onRequest(r)}>Request ahead</Button>}
              </li>
            ))}
          </ul>
        )}
        {filtered.length > FIRST_ROWS && (
          <Button type="button" variant="ghost" className={TAP_MD} onClick={() => setAll((v) => !v)}>{all ? 'Show fewer' : `Show all (${filtered.length})`}</Button>
        )}

        {advance.length > 0 && (
          <div className="mt-4 space-y-2">
            <h3 className="text-sm font-semibold">Advance requests</h3>
            <ul className="space-y-2">
              {advance.map((a) => {
                const own = a.current_submission?.submitted_by_login === viewerId
                return (
                  <li key={a.id} className="flex flex-wrap items-center gap-x-3 gap-y-1 rounded-md border p-2 text-sm">
                    <span className="font-medium break-words">{a.guard_full_name ?? '—'}</span>
                    <span className="text-muted-foreground">day 7 expected <PhtDate ymd={a.expected_date} /></span>
                    <StatusChip tone={a.status === 'approved' ? 'success' : a.status === 'rejected' ? 'danger' : 'warning'}>{ADVANCE_STATUS_LABELS[a.status]}</StatusChip>
                    {a.current_submission && <span className="text-muted-foreground break-words">{a.current_submission.reason_text}</span>}
                    {a.status === 'returned' && a.current_decision?.note && <span className="break-words">Returned: {a.current_decision.note}</span>}
                    <span className="ml-auto flex flex-wrap gap-2">
                      {rights.canSubmit && a.status === 'returned' && <Button type="button" className={TAP_MD} onClick={() => onResubmit(a)}>Resubmit</Button>}
                      {rights.canDecide && a.status === 'for_approval' && !own && (
                        <>
                          <Button type="button" variant="success" className={TAP_MD} onClick={() => onDecide(a, 'approved')}>Approve</Button>
                          <Button type="button" variant="outline" className={TAP_MD} onClick={() => onDecide(a, 'returned')}>Return</Button>
                          <Button type="button" variant="destructive" className={TAP_MD} onClick={() => onDecide(a, 'rejected')}>Reject</Button>
                        </>
                      )}
                    </span>
                  </li>
                )
              })}
            </ul>
          </div>
        )}
      </Panel>
    </div>
  )
}
