// The words and tones for the sound-off board's shift statuses, shared by the two client pages (McDonald's, Planet Sports).
import { StatusChip, type StatusTone } from '@/components/ui/status-chip'
import type { Finding, ShiftStatus, ShiftView } from '@/lib/soundoff/shift-board'
import { isNoonPhtAnchor, formatPhtTimeIso, phtDateOf } from '@/lib/datetime/pht'
import { formatPhtDateTime } from '@/lib/datetime/pht-datetime'

const clock = (iso: string) => formatPhtTimeIso(iso).replace(/^0/, '')

/** A Start / End time as the cells show it. A date is added when it is not the duty's own day. */
export function filingText(time: string, byStaff: boolean, onDate?: string): string {
  if (isNoonPhtAnchor(time)) return 'filed by staff, time not known'
  const shown = onDate && phtDateOf(time) !== onDate ? formatPhtDateTime(time, 'monthDay') : clock(time)
  return byStaff ? `about ${shown}, filed by staff` : shown
}

/** The status word; `guards short` statuses carry their counts. */
export function shiftLabel(status: ShiftStatus, view: ShiftView): string {
  switch (status) {
    case 'na': return '—'
    case 'reported_no_post': return 'Reported, no post required'
    case 'closed': return 'Closed'
    case 'hours_not_set': return 'Hours not set'
    case 'due': return view.at ? `Due ${clock(view.at)}` : 'Due'
    case 'on_duty': return 'On duty'
    case 'partial_on_duty': return `${view.have} of ${view.required} on duty`
    case 'ended_near': return view.at ? `Ended ${clock(view.at)}` : 'Ended'
    case 'ended_time_unknown': return 'Ended, time not known'
    case 'reliever_needed': return 'Reliever needed'
    case 'ended_early': return 'Ended early'
    case 'no_start': return 'No Start'
    case 'no_reliever': return 'No reliever'
    case 'start_missing': return 'Start missing'
    case 'short_reported':
      // With a day guard who stayed the night, the count is of posts covered.
      if (view.coveredByDay === 0) return `${view.reported} of ${view.required} reported`
      return view.reported === 0
        ? `${view.coveredByDay} of ${view.required} covered by the day guard`
        : `${view.reported + view.coveredByDay} of ${view.required} covered`
    case 'short_at_end': return `${view.atEnd + view.coveredByDay} of ${view.required} at the end`
    case 'end_pending': return 'End pending'
    case 'no_end': return 'No End'
    case 'covered_by_day': return 'Covered by the day guard'
    case 'completed': return 'Completed'
    case 'end_unchecked': return 'Could not check the End'
  }
}

const TONE: Record<ShiftStatus, StatusTone> = {
  na: 'neutral', reported_no_post: 'neutral', closed: 'neutral', hours_not_set: 'neutral', due: 'neutral', on_duty: 'info',
  partial_on_duty: 'warning', ended_near: 'neutral', ended_time_unknown: 'warning', reliever_needed: 'danger',
  ended_early: 'warning', no_start: 'danger', no_reliever: 'danger', start_missing: 'warning', short_reported: 'warning',
  short_at_end: 'warning', end_pending: 'warning', no_end: 'warning', covered_by_day: 'success', completed: 'success',
  end_unchecked: 'warning',
}

function span(minutes: number): string {
  const h = Math.floor(minutes / 60)
  const m = minutes % 60
  return [h ? `${h} h` : '', m ? `${m} min` : ''].filter(Boolean).join(' ')
}
const claimed = (hours: number | null, word = '') => (hours === null ? '' : `, ${word}${hours} h`)

export function findingText(f: Finding, view: ShiftView, isToday: boolean): string {
  // A guard's name is needed only when more than one guard is on the shift.
  const many = new Set(view.duties.map((d) => d.guardId)).size > 1
  const who = (guard: string, text: string) => (many ? `${guard}: ${text}` : text)
  switch (f.kind) {
    case 'also': return shiftLabel(f.status, view)
    case 'claims': return who(f.guard, `claims ${f.hours} h`)
    case 'end_filed_late': return who(f.guard, `End filed late, ${formatPhtDateTime(f.at, 'monthDay')}${claimed(f.hours)}`)
    case 'end_as_filed': return who(f.guard, `End ${formatPhtDateTime(f.at, 'monthDay')}${claimed(f.hours, 'claims ')}`)
    case 'time_unknown': return who(f.guard, `filed by staff, time not known${claimed(f.hours)}`)
    case 'staff_must_end': return who(f.guard, 'Staff must file the End')
    case 'staff_end_unmatched':
      return who(f.guard, `Staff filed an End${f.hours === null ? '' : ` (${f.hours} h)`}, not matched to this Start`)
    case 'started_late': return who(f.guard, `started ${span(f.minutes)} late`)
    case 'left_early': return who(f.guard, `left ${f.about ? 'about ' : ''}${span(f.minutes)} early`)
    case 'earlier_open': return `${f.guard}: last night's duty has no End yet`
    case 'day_guard_until': return `Day guard stayed until about ${clock(f.at)}`
    case 'day_guard_on': return 'Day guard still on duty'
    case 'day_guard_posts': return f.posts === 1 ? '1 post covered by the day guard' : `${f.posts} posts covered by day guards`
    case 'no_end_here': return 'No End filed at this store'
    case 'day_off': return `${isToday ? 'Day off today' : 'Day off'}: ${f.names.join(', ')}`
    case 'closes_other_store': return `${f.guard}'s End here closes a Start at another store.`
    case 'ended_other_store': return `${f.guard}'s End was filed at another store.`
  }
}

/** The status chip with the findings lines under it. */
export function ShiftStatusBlock({ view, isToday }: { view: ShiftView; isToday: boolean }) {
  const label = shiftLabel(view.status, view)
  return (
    <div className="flex flex-col items-center gap-1">
      {view.status === 'na' ? <span className="text-xs text-muted-foreground">—</span> : (
        <StatusChip
          tone={view.status === 'partial_on_duty' && !view.needsAction ? 'neutral' : TONE[view.status]}
          icon={view.needsAction ? 'attention' : 'waiting'}
          // A short status stays on one line; the few long ones may wrap instead of widening the table.
          className={label.length <= 16 ? 'whitespace-nowrap' : undefined}
        >
          {label}
        </StatusChip>
      )}
      {view.findings.map((f, i) => (
        <span key={i} className="max-w-44 text-xs leading-tight text-muted-foreground">{findingText(f, view, isToday)}</span>
      ))}
    </div>
  )
}

/** One duty of last night: "Guard A, 6:45 PM to 6:05 AM"; a duty still open is the name alone. */
function lastNightDuty(d: ShiftView['duties'][number]): string {
  const unknown = 'filed by staff, time not known'
  const time = (f: NonNullable<typeof d.end>) => (f.at ? filingText(f.at, f.byStaff) : unknown)
  const { start, end } = d
  if (!end) return d.guardName
  if (start && !start.at && !end.at) return `${d.guardName}, ${unknown}`
  const ended = end.filedLate ? `End filed late, ${time(end)}` : null
  if (!start) return `${d.guardName}, ${ended ?? `End ${time(end)}`}`
  // Both filed by staff: say it once.
  if (start.at && start.byStaff && end.at && end.byStaff) return `${d.guardName}, about ${clock(start.at)} to ${clock(end.at)}, filed by staff`
  return `${d.guardName}, ${time(start)}${ended ? `, ${ended}` : ` to ${time(end)}`}`
}

/** "Last night: No End, Guard A" or "Last night: Completed, Guard A, 6:45 PM to 6:05 AM" under the store name on today's page:
 *  this morning's End belongs to last night, so this line is the only place it shows. */
export function LastNightLine({ view }: { view: ShiftView | null }) {
  if (!view || view.status === 'closed') return null
  // A filing at another store is only said by its finding: the End here has no duty of its own.
  const outside = view.findings.filter((f) => f.kind === 'closes_other_store' || f.kind === 'ended_other_store')
  if (view.status === 'na' && outside.length === 0) return null
  const open = view.duties.filter((d) => !d.end)
  const duties = [...open, ...view.duties.filter((d) => d.end)].map(lastNightDuty)
  const head = view.status === 'na' ? '' : [shiftLabel(view.status, view), ...(duties.length ? [duties.join('; ')] : [])].join(', ')
  // A day guard filling a night post explains a night the duties alone do not.
  const covered = view.findings.filter((f) => f.kind === 'day_guard_posts')
  const own = [head, ...covered.map((f) => findingText(f, view, true))].filter(Boolean)
  const lines = [
    ...own.map((line, i) => (i < own.length - 1 || outside.length ? `${line}.` : line)),
    ...outside.map((f) => findingText(f, view, true)),
  ]
  return (
    <span className="block text-xs font-normal text-muted-foreground">
      Last night: {lines.join(' ')}
    </span>
  )
}
