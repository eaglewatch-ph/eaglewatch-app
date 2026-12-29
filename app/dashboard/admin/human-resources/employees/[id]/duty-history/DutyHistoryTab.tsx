// Duty History tab — server component. Year strip + month-by-day heatmap
// + per-pay-period rollup table. Driven by dtr_entries.
//
// Period codes deep-link to the DMC pivot when the period has a single
// resolvable detachment + a known client (McDo / Planet Sports). Multi-
// detachment or unknown-client periods render plain text.
//
// Pagination: 10 periods per page, sorted newest-first, with future
// periods filtered out. Page selection via ?dh_page=N. Default page 1
// puts the current period at the top of the table for the current year,
// or the latest period of the selected year for historical views.

import Link from 'next/link'
import CalendarGrid from '@/components/admin/queue-page/CalendarGrid'
import YearTabStrip from '@/components/admin/profile/YearTabStrip'
import PeriodSummaryTable from '@/components/admin/profile/PeriodSummaryTable'
import { loadDutyHistory } from './queries'
import { summarizePeriods, type DtrDayStatus } from '@/lib/duty-history/period-summary'
import { dmcHrefForPeriod } from '@/lib/dmc/href'
import { cn } from '@/lib/utils'
import { TAP_MD } from '@/lib/ui/tap-target'
import { getRequestTodayPHT } from '@/lib/datetime/request-now'
import { LoadFailedAlert } from '@/components/ui/load-failed-alert'
import { Panel } from '@/components/ui/panel'

// Keys are DtrDayStatus. `absent` is neither duty nor rest — it reads as a
// problem, so it gets the only red in the scale (it fell through to the green
// on_time tone until it had a tone of its own).
const STATUS_TONE: Record<string, string> = {
  on_time:   'bg-green-300',
  undertime: 'bg-amber-300',
  day_off:   'bg-gray-200',
  unfiled_off: 'bg-muted border border-dashed border-muted-foreground',
  leave:     'bg-blue-200',
  absent:    'bg-red-300',
}

const LEGEND: readonly DtrDayStatus[] = ['on_time', 'undertime', 'absent', 'day_off', 'unfiled_off', 'leave']

const statusText = (s: DtrDayStatus): string => (s === 'unfiled_off' ? 'no duty (day off, not filed)' : s.replace('_', ' '))

const PERIODS_PER_PAGE = 10

type Props = {
  guardId: string
  selectedYear: number
  selectedPage: number
  hrefForYear: (y: number) => string
  hrefForPage: (p: number) => string
}

export default async function DutyHistoryTab({
  guardId,
  selectedYear,
  selectedPage,
  hrefForYear,
  hrefForPage,
}: Props) {
  // A failed read shows an alert in the tab's place: thrown, it would replace the whole profile with the admin error page.
  let history: Awaited<ReturnType<typeof loadDutyHistory>>
  try {
    history = await loadDutyHistory(guardId, selectedYear)
  } catch (e) {
    console.error('[employee-profile] duty-history read failed', e)
    return <LoadFailedAlert what="the duty history" />
  }
  const { perDay, detByDay, availableYears } = history
  const allPeriods = summarizePeriods(selectedYear, perDay, detByDay)

  // Today in PHT (UTC+8). Used to filter out periods that haven't started yet.
  const todayIsoFull = getRequestTodayPHT()

  // Filter out future periods (startIso > today) and sort newest-first.
  // For the current year this puts the current period at the top; for
  // historical years it puts the latest period of that year at the top.
  const visiblePeriods = allPeriods
    .filter((p) => p.startIso <= todayIsoFull)
    .sort((a, b) => b.startIso.localeCompare(a.startIso))

  const totalPages = Math.max(1, Math.ceil(visiblePeriods.length / PERIODS_PER_PAGE))
  const clampedPage = Math.min(Math.max(1, selectedPage), totalPages)
  const pageStart = (clampedPage - 1) * PERIODS_PER_PAGE
  const pagedPeriods = visiblePeriods.slice(pageStart, pageStart + PERIODS_PER_PAGE)

  const monthRows = Array.from({ length: 12 }, (_, i) => ({
    id: `${selectedYear}-${String(i + 1).padStart(2, '0')}`,
    label: new Date(Date.UTC(selectedYear, i, 1)).toLocaleString('en-US', { month: 'short', timeZone: 'UTC' }),
  }))
  const dayCols = Array.from({ length: 31 }, (_, i) => String(i + 1).padStart(2, '0'))

  const bars = perDay.map((d) => ({
    rowId: d.date.slice(0, 7),
    startIso: d.date.slice(-2),
    endIso: d.date.slice(-2),
    label: `${d.status === 'unfiled_off' ? statusText(d.status) : d.status} · ${d.date}`,
    toneClass: STATUS_TONE[d.status] ?? 'bg-gray-100',
  }))

  const todayKey = todayIsoFull.startsWith(String(selectedYear)) ? todayIsoFull.slice(-2) : '00'

  if (perDay.length === 0 && availableYears.length === 1 && availableYears[0] === selectedYear) {
    return (
      <Panel className="p-6 text-sm text-muted-foreground">
        No DTR entries yet for this employee.
      </Panel>
    )
  }

  return (
    <div className="space-y-4">
      <YearTabStrip availableYears={availableYears} currentYear={selectedYear} hrefFor={hrefForYear} />
      <div>
        <h3 className="text-sm font-medium text-foreground mb-2">Duty heatmap</h3>
        <CalendarGrid
          rowAxis="months"
          rows={monthRows}
          days={dayCols}
          bars={bars}
          todayIso={todayKey}
        />
        <div className="mt-2 flex flex-wrap gap-3 text-xs text-muted-foreground">
          {LEGEND.map((s) => (
            <span key={s} className="inline-flex items-center gap-1">
              <span className={`inline-block w-3 h-3 rounded-sm ${STATUS_TONE[s]}`} />{statusText(s)}
            </span>
          ))}
        </div>
      </div>
      <div>
        <h3 className="text-sm font-medium text-foreground mb-2">Period summary</h3>
        <PeriodSummaryTable
          periods={pagedPeriods}
          dmcHrefFor={(p) => dmcHrefForPeriod({
            clientName: p.clientName,
            detachmentId: p.detachmentId,
            periodStart: p.startIso,
            periodEnd: p.endIso,
          })}
        />
        {totalPages > 1 && (
          <div className="mt-2 flex items-center justify-between text-xs text-muted-foreground">
            <span>
              Showing {pageStart + 1}–{Math.min(pageStart + PERIODS_PER_PAGE, visiblePeriods.length)} of {visiblePeriods.length}
            </span>
            <div className="flex items-center gap-3">
              {clampedPage > 1 ? (
                <Link href={hrefForPage(clampedPage - 1)} className={cn('inline-flex items-center text-link hover:underline', TAP_MD)} prefetch={false}>
                  ← Prev
                </Link>
              ) : (
                <span className="text-muted-foreground opacity-60">← Prev</span>
              )}
              <span className="font-medium">Page {clampedPage} of {totalPages}</span>
              {clampedPage < totalPages ? (
                <Link href={hrefForPage(clampedPage + 1)} className={cn('inline-flex items-center text-link hover:underline', TAP_MD)} prefetch={false}>
                  Next →
                </Link>
              ) : (
                <span className="text-muted-foreground opacity-60">Next →</span>
              )}
            </div>
          </div>
        )}
      </div>
    </div>
  )
}
