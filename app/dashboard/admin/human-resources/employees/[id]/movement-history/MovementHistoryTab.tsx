// Movement History tab — server component. Renders a year strip, a
// month-by-day heatmap, and a single-row event timeline for the selected
// year. Data lives in guard_movement_reports keyed by effective_date.
//
// The MVP heatmap uses 12 month rows × 31 day columns. Bars set rowId to
// `YYYY-MM` and start/end ISO to the 2-char day-of-month string so
// CalendarGrid's `iso >= b.startIso && iso <= b.endIso` cell match works.
// Missing days (Feb 30) render as empty cells — acceptable v1 quirk.

// IasPdfButton is a client-only island — it needs onClick to trigger the
// dynamic import + server action. The rest of MovementHistoryTab stays as
// an async server component.
import IasPdfButton from './IasPdfButton'

import CalendarGrid from '@/components/admin/queue-page/CalendarGrid'
import YearTabStrip from '@/components/admin/profile/YearTabStrip'
import EventTimeline from '@/components/admin/profile/EventTimeline'
import { listMovementHistoryYears, listMovementHistoryEvents } from './queries'
import { MOVEMENT_LABEL } from '@/lib/movements/labels'
import { employeeStatusDotClass } from '@/lib/employee-status-tone'
import DisciplineCasePill from '@/components/movements/DisciplineCasePill'
import SystemFiledBadge from '@/components/movements/SystemFiledBadge'
import { systemFiledBadgeCopy } from '@/lib/movements/system-filed-copy'
import { cn } from '@/lib/utils'
import { TAP_MD } from '@/lib/ui/tap-target'
import { getRequestTodayPHT } from '@/lib/datetime/request-now'
import { LoadFailedAlert } from '@/components/ui/load-failed-alert'
import { Panel } from '@/components/ui/panel'

const MONTHS = ['01','02','03','04','05','06','07','08','09','10','11','12']

function buildMonthRows(year: number) {
  return MONTHS.map((mm, idx) => ({
    id: `${year}-${mm}`,
    label: new Date(Date.UTC(year, idx, 1)).toLocaleString('en-US', { month: 'short', timeZone: 'UTC' }),
  }))
}

type Props = { guardId: string; selectedYear: number; hrefForYear: (y: number) => string }

export default async function MovementHistoryTab({ guardId, selectedYear, hrefForYear }: Props) {
  // A failed read shows an alert in the tab's place: thrown, it would replace the whole profile with the admin error page.
  let years: Awaited<ReturnType<typeof listMovementHistoryYears>>
  let events: Awaited<ReturnType<typeof listMovementHistoryEvents>>
  try {
    ;[years, events] = await Promise.all([
      listMovementHistoryYears(guardId),
      listMovementHistoryEvents(guardId, selectedYear),
    ])
  } catch (e) {
    console.error('[employee-profile] movement-history read failed', e)
    return <LoadFailedAlert what="the movement history" />
  }

  const yearsList = years.length > 0 ? years.map((y) => y.year) : [selectedYear]
  const monthRows = buildMonthRows(selectedYear)
  const dayCols = Array.from({ length: 31 }, (_, i) => String(i + 1).padStart(2, '0'))

  // Today highlight: only meaningful when looking at the current year.
  const todayIso = getRequestTodayPHT()
  const todayKey = todayIso.startsWith(String(selectedYear)) ? todayIso.slice(-2) : '00'

  const heatmapBars = events.map((e) => ({
    rowId: e.iso.slice(0, 7),         // YYYY-MM
    startIso: e.iso.slice(-2),
    endIso: e.iso.slice(-2),
    label: `${MOVEMENT_LABEL[e.kind] ?? e.kind} · ${e.iso}`,
    toneClass: employeeStatusDotClass(e.kind),
  }))

  if (events.length === 0 && years.length === 0) {
    return (
      <Panel className="p-6 text-sm text-muted-foreground">
        No movement history yet for this employee.
      </Panel>
    )
  }

  return (
    <div className="space-y-4">
      <YearTabStrip availableYears={yearsList} currentYear={selectedYear} hrefFor={hrefForYear} />
      <div>
        <h3 className="text-sm font-medium text-foreground mb-2">Year heatmap</h3>
        <CalendarGrid
          rowAxis="months"
          rows={monthRows}
          days={dayCols}
          bars={heatmapBars}
          todayIso={todayKey}
        />
      </div>
      <div>
        <h3 className="text-sm font-medium text-foreground mb-2">Event timeline</h3>
        <EventTimeline year={selectedYear} events={events} />
      </div>
      {/* [X1] The dots above cannot carry a badge, so rows the system filed (roster import / auto-closed leave) are listed here. */}
      {events.some((e) => e.systemFiled && systemFiledBadgeCopy(e.systemFiled)) && (
        <div>
          <h3 className="text-sm font-medium text-foreground mb-2">Filed automatically</h3>
          <ul className="space-y-1">
            {events
              .filter((e) => e.systemFiled && systemFiledBadgeCopy(e.systemFiled))
              .map((e, i) => (
                <li key={i} className="flex flex-wrap items-center gap-2 text-sm text-foreground">
                  <span className="font-mono text-muted-foreground tabular-nums">{e.iso}</span>
                  {e.href ? (
                    <a href={e.href} className={cn('inline-flex items-center text-link hover:underline', TAP_MD)}>
                      {MOVEMENT_LABEL[e.kind] ?? e.kind}
                    </a>
                  ) : (
                    <span>{MOVEMENT_LABEL[e.kind] ?? e.kind}</span>
                  )}
                  {e.systemFiled && <SystemFiledBadge row={e.systemFiled} />}
                </li>
              ))}
          </ul>
        </div>
      )}
      {events.some((e) => e.kind === 'request_back_to_duty' && e.rbtd_is_discipline_case) && (
        <div>
          <h3 className="text-sm font-medium text-foreground mb-2">Back-to-Duty events</h3>
          <ul className="space-y-1">
            {events
              .filter((e) => e.kind === 'request_back_to_duty')
              .map((e, i) => (
                <li key={i} className="flex items-center gap-2 text-sm text-foreground">
                  <span className="font-mono text-muted-foreground tabular-nums">{e.iso}</span>
                  {e.href ? (
                    <a href={e.href} className={cn('inline-flex items-center text-link hover:underline', TAP_MD)}>
                      {MOVEMENT_LABEL['request_back_to_duty'] ?? 'Request Back to Duty'}
                    </a>
                  ) : (
                    <span>{MOVEMENT_LABEL['request_back_to_duty'] ?? 'Request Back to Duty'}</span>
                  )}
                  {e.rbtd_is_discipline_case && (
                    <DisciplineCasePill reason={
                      e.ias_records?.blotter_case_no
                        ? `${e.ias_records.blotter_case_no} · ${e.rbtd_violation_count ?? 0} violation(s)`
                        : `${e.rbtd_violation_count ?? 0} violation(s)`
                    } />
                  )}
                  {e.rbtd_ias_record_id && (
                    <IasPdfButton iasRecordId={e.rbtd_ias_record_id} />
                  )}
                </li>
              ))}
          </ul>
        </div>
      )}
    </div>
  )
}
