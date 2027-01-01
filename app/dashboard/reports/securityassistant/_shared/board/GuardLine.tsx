// One guard's Start and End on a shift, with his own marks and his incident-report mark.
import { Check, ChevronRight } from 'lucide-react'
import { StatusChip } from '@/components/ui/status-chip'
import { TAP_MD } from '@/lib/ui/tap-target'
import { addDaysPHT } from '@/lib/datetime/pht'
import type { Duty, Filing, Finding, ShiftView } from '@/lib/soundoff/shift-board'
import type { DetachmentStatus } from '../soundoff-page-data'
import { filingText, findingText } from '../shift-status'
import { dutyKey, type ShiftKey } from './board-logic'
import type { BoardContext } from './context'

const WARNINGS = new Set<Finding['kind']>(['started_late', 'left_early', 'end_filed_late', 'staff_must_end', 'staff_end_unmatched'])

const timeText = (f: Filing, onDate: string) => (f.at ? filingText(f.at, f.byStaff, onDate) : 'filed by staff, time not known')

export function GuardLine({ store, shiftKey, view, duty, findings, ctx }: {
  store: DetachmentStatus
  shiftKey: ShiftKey
  view: ShiftView
  duty: Duty
  /** This guard's own findings. */
  findings: Finding[]
  ctx: BoardContext
}) {
  const uir = ctx.uir.get(dutyKey(duty))
  const streak = ctx.extras.streaks[duty.guardId]
  const open = (side: 'start' | 'end', tab?: 'uir') =>
    ctx.openBox({ store, shiftKey, guard: { id: duty.guardId, name: duty.guardName }, duty, side, tab })
  // A night's End normally falls on the next day: a date is written only when it is not the expected one.
  const endDate = shiftKey === 'DS' ? duty.workDate : addDaysPHT(duty.workDate, 1)
  const start = duty.start ? timeText(duty.start, duty.workDate) : 'not filed'
  const end = duty.end ? timeText(duty.end, endDate)
    : duty.endedElsewhere ? 'filed at another store'
      : view.over ? 'not filed' : '—'
  const link = `rounded text-left hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring ${TAP_MD}`
  // One guard's text never repeats his name.
  const alone = { ...view, duties: [duty] }

  return (
    <div className="border-t pt-1 text-xs">
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
        <button type="button" className={`${link} font-medium text-foreground`} onClick={() => open(duty.startId ? 'start' : 'end')}>
          {duty.guardName}
        </button>
        {streak && <StatusChip tone="warning" icon="attention">Day {streak} in a row</StatusChip>}
      </div>
      <div className="flex flex-wrap items-center justify-between gap-x-2">
        <span className="flex flex-wrap items-center gap-x-3 text-muted-foreground">
          <button type="button" className={link} title="Click to review sound-off" onClick={() => open('start')}>
            Start <span className="font-medium text-foreground">{start}</span>
          </button>
          <button type="button" className={link} title="Click to review sound-off" onClick={() => open('end')}>
            End <span className="font-medium text-foreground">{end}</span>
          </button>
        </span>
        {uir && (() => {
          const body = uir.tone === 'warning'
            ? <StatusChip tone="warning" icon="attention">{uir.text}</StatusChip>
            : uir.tone === 'ok'
              ? <span className="inline-flex items-center gap-1 text-success-fg"><Check className="size-3" aria-hidden="true" />{uir.text}</span>
              : <span className="text-muted-foreground">{uir.text}</span>
          return ctx.canSeeUir ? (
            <button type="button" className={`${link} inline-flex items-center gap-0.5`} aria-label={`${uir.text}, ${duty.guardName}: open incident report history`}
              onClick={() => open(duty.startId ? 'start' : 'end', 'uir')}>
              {body}<ChevronRight className="size-3 text-muted-foreground" aria-hidden="true" />
            </button>
          ) : body
        })()}
      </div>
      {findings.map((f, i) => WARNINGS.has(f.kind)
        ? <StatusChip key={i} tone="warning" icon="attention" className="mt-1 mr-1">{findingText(f, alone, ctx.viewing === 'today')}</StatusChip>
        : <p key={i} className="text-muted-foreground">{findingText(f, alone, ctx.viewing === 'today')}</p>)}
    </div>
  )
}
