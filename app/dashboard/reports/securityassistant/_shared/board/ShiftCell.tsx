// Everything about one shift at one store: status, count, hours, each guard, findings, then the action a problem needs.
import Link from 'next/link'
import { Pencil, Phone } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { StatusChip } from '@/components/ui/status-chip'
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover'
import { TAP_MD } from '@/lib/ui/tap-target'
import { addDaysPHT } from '@/lib/datetime/pht'
import type { Finding, ShiftStatus, ShiftView } from '@/lib/soundoff/shift-board'
import type { DetachmentStatus, RequiredBreakdown } from '../soundoff-page-data'
import { ShiftChip, findingText, shiftLabel } from '../shift-status'
import { dutyKey, uirQueueHref, type ShiftKey } from './board-logic'
import { GuardLine } from './GuardLine'
import type { BoardContext } from './context'

/** Findings that name a guard of ANOTHER shift or store: they stay under the status. */
const NOT_ON_A_LINE = new Set<Finding['kind']>(['earlier_open', 'closes_other_store', 'ended_other_store'])
/** A guard is missing, so filing a Start or End for one is the way out. No End has its own button. */
const NO_FILE_FOR: readonly ShiftStatus[] = ['no_end', 'ended_time_unknown']

const linkClass = `inline-flex items-center gap-1 rounded text-info-fg hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring ${TAP_MD}`

function breakdownLines(req: RequiredBreakdown): string[] {
  const lines: string[] = []
  if (req.base > 0) lines.push(`Permanent (guard order): ${req.base}`)
  if (req.temp > 0) lines.push(`Temporary (guard order): +${req.temp}`)
  else if (req.temp < 0) lines.push(`Temporary (guard order): −${-req.temp}`)
  if (req.drift) lines.push(`The store record says ${req.staticCount}; the guard order says ${req.base}`)
  for (const line of req.sourceLines) {
    const dates = line.startDate || line.endDate ? `${line.startDate ?? '—'} → ${line.endDate ?? 'open'}` : 'open-ended'
    lines.push(`${line.requestType} ${line.dayCount} ${line.postType} ${line.shift} (${line.hoursPerDay ?? '?'}h/day, ${dates})`)
  }
  return lines
}

/** "1 of 2 on duty" while it can still be worked, "reported" once over; tap for the guard order lines. */
function Count({ view, req, past }: { view: ShiftView; req: RequiredBreakdown | null; past: boolean }) {
  if (view.required === 0 || view.status === 'closed') return null
  const over = view.over || past
  const have = over ? view.reported : view.have
  const text = `${have} of ${view.required} ${over ? 'reported' : 'on duty'}`
  // The status can already be this sentence.
  if (text === shiftLabel(view.status, view)) return null
  const tone = have >= view.required ? 'text-success-fg' : view.needsAction ? 'text-danger-fg' : 'text-foreground'
  const lines = req ? breakdownLines(req) : []
  const className = `text-xs font-semibold tabular-nums ${tone}`
  if (lines.length === 0) return <span className={className}>{text}</span>
  return (
    <Popover>
      <PopoverTrigger className={`${className} rounded underline decoration-dotted underline-offset-2 ${TAP_MD}`}>{text}</PopoverTrigger>
      <PopoverContent className="w-72 space-y-1 text-xs">
        {lines.map((line, i) => <p key={i}>{line}</p>)}
      </PopoverContent>
    </Popover>
  )
}

export function DayOffLine({ store, isToday, ctx }: { store: DetachmentStatus; isToday: boolean; ctx: BoardContext }) {
  if (store.dayOffGuards.length === 0) return null
  return (
    <p className="flex flex-wrap items-center gap-x-1 text-xs text-muted-foreground">
      {isToday ? 'Day off today:' : 'Day off:'}
      {store.dayOffGuards.map((name, i) => {
        const row = store.dayOffList[i]
        if (!row) return <span key={i} className="font-medium text-foreground">{name}</span>
        return (
          <button key={row.id} type="button" className={`rounded font-medium text-foreground hover:underline ${TAP_MD}`}
            onClick={() => ctx.openBox({ store, shiftKey: 'DS', guard: { id: row.guardId, name }, dayOffId: row.id, side: 'start' })}>
            {name}
          </button>
        )
      })}
    </p>
  )
}

function CallList({ store, shiftKey, ctx }: { store: DetachmentStatus; shiftKey: ShiftKey; ctx: BoardContext }) {
  const guards = ctx.extras.callGuards[`${store.id}:${shiftKey}`] ?? []
  if (guards.length === 0) return null
  return (
    <div className="space-y-1 text-xs">
      <p className="text-muted-foreground">{ctx.viewing === 'past' ? 'Currently assigned here' : 'Assigned here'}</p>
      {[...guards].sort((a, b) => Number(b.lastWorkedThisShift) - Number(a.lastWorkedThisShift)).map((g, i) => (
        <div key={g.guardId} className="flex items-center justify-between gap-2">
          <span className="min-w-0 break-words">
            <span className="font-medium">{g.name}</span>
            {g.lastWorkedThisShift && <span className="block text-muted-foreground">Last on this shift here</span>}
          </span>
          <Button asChild size="sm" variant={i === 0 ? 'default' : 'outline'} className={TAP_MD}>
            <a href={`tel:${g.phone}`} aria-label={`Call ${g.name}`} className={TAP_MD}><Phone aria-hidden="true" />Call</a>
          </Button>
        </div>
      ))}
    </div>
  )
}

export function ShiftCell({ store, shiftKey, view, ctx }: { store: DetachmentStatus; shiftKey: ShiftKey; view: ShiftView; ctx: BoardContext }) {
  const day = shiftKey === 'DS'
  const past = ctx.viewing === 'past'
  const isToday = ctx.viewing === 'today'
  const empty = view.status === 'na' && view.duties.length === 0
  const range = day ? store.dsTimeRange : shiftKey === 'NS' ? store.nsTimeRange : store.nsHrsLabel
  const hours = day ? store.dsHoursPerDay : store.nsHoursPerDay
  const drift = day ? store.dsDriftTip : store.nsDriftTip
  const orderRates = day ? store.dsOrderRates : store.nsOrderRates
  // Last night's count has no order breakdown of its own.
  const req = shiftKey === 'LAST' ? null : day ? store.dsRequired : store.nsRequired

  const guards = new Set(view.duties.map((d) => d.guardName))
  const onLine = (f: Finding) => 'guard' in f && !NOT_ON_A_LINE.has(f.kind) && guards.has(f.guard)
  const general = view.findings.filter((f) => f.kind !== 'day_off' && !onLine(f))
  const linesDrawn = new Set<string>()

  const noEnd = view.status === 'no_end' || view.findings.some((f) => f.kind === 'no_end_here')
  const openStarts = view.duties.filter((d) => d.startId && !d.end && !d.endId && !d.unmatchedStaffEndId && !d.endedElsewhere
    && (noEnd || view.findings.some((f) => f.kind === 'staff_must_end' && f.guard === d.guardName))
    && ctx.canFile(store.id, shiftKey, d.guardId))
  const reliever = view.status === 'reliever_needed' || view.status === 'no_reliever'
  const fileFor = view.needsAction && !NO_FILE_FOR.includes(view.status) && ctx.canFile(store.id, shiftKey)
  // Every report filed at this store for this shift, apart from the guards' own marks (those count one guard's, at any store).
  const filed = store.uirBy?.[shiftKey].length ?? 0
  const unlisted = ctx.extras.otherReports[store.id]?.[shiftKey] ?? 0
  const filedText = `${filed} incident report${filed === 1 ? '' : 's'} here`
    + (unlisted > 0 ? `, ${unlisted} by ${unlisted === 1 ? 'a guard' : 'guards'} not listed` : '')
  const filedHref = uirQueueHref(ctx.client, store.id, shiftKey === 'LAST' ? addDaysPHT(ctx.dateValue, -1) : ctx.dateValue, shiftKey !== 'DS')

  return (
    <div className="space-y-1.5 text-left">
      {empty ? (
        <p className="text-xs text-muted-foreground">{day ? 'No day post' : 'No night post'}</p>
      ) : (
        <>
          <div className="flex flex-wrap items-center justify-between gap-1">
            {view.status !== 'na' && <ShiftChip view={view} />}
            <Count view={view} req={req} past={past} />
          </div>
          {range && range !== '—' && (
            <div className="flex flex-wrap items-center gap-1 text-xs text-muted-foreground">
              {ctx.canEditHours(store.id) ? (
                <button type="button" className={linkClass} aria-label={`Edit ${day ? 'day' : 'night'} shift hours, ${store.name}`}
                  onClick={() => ctx.editHours(store, day ? 'ds' : 'ns')}>
                  {range} · {hours}h<Pencil className="size-3" aria-hidden="true" />
                </button>
              ) : <span>{range} · {hours}h</span>}
              {drift && (
                <span title={drift}>
                  <StatusChip tone="warning" icon="attention">Order says {orderRates.map((r) => `${r}h`).join(', ') || '0h'}</StatusChip>
                </span>
              )}
            </div>
          )}
          {req && req.temp !== 0 && (
            <StatusChip tone="info">{req.temp > 0 ? `+${req.temp}` : `−${-req.temp}`} temporary</StatusChip>
          )}
          {req?.drift && <StatusChip tone="warning" icon="attention">Count differs from order</StatusChip>}
        </>
      )}
      {day && <DayOffLine store={store} isToday={isToday} ctx={ctx} />}
      {view.duties.map((duty) => {
        // A guard with two duties here gets his findings once.
        const first = !linesDrawn.has(duty.guardName)
        linesDrawn.add(duty.guardName)
        const own = first ? view.findings.filter((f) => onLine(f) && 'guard' in f && f.guard === duty.guardName) : []
        return <GuardLine key={dutyKey(duty)} store={store} shiftKey={shiftKey} view={view} duty={duty} findings={own} ctx={ctx} />
      })}
      {general.map((f, i) => <p key={i} className="text-xs text-muted-foreground">{findingText(f, view, isToday)}</p>)}
      {filed === 0
        ? !empty && <p className="text-xs text-muted-foreground">Incident reports here: —</p>
        : ctx.canSeeUir
          ? <Link href={filedHref} className={`${linkClass} text-xs`}>{filedText}</Link>
          : <p className="text-xs text-muted-foreground">{filedText}</p>}
      {view.status === 'no_start' && <CallList store={store} shiftKey={shiftKey} ctx={ctx} />}
      {(openStarts.length > 0 || reliever || fileFor) && (
        <div className="flex flex-wrap gap-2">
          {openStarts.map((d) => (
            <Button key={dutyKey(d)} type="button" size="sm" variant="outline" className={TAP_MD}
              onClick={() => ctx.openBox({ store, shiftKey, guard: { id: d.guardId, name: d.guardName }, duty: d, side: 'end', closesStartId: d.startId! })}>
              {guards.size > 1 ? `File End: ${d.guardName}` : 'File End'}
            </Button>
          ))}
          {reliever && (
            <Button asChild size="sm" variant="outline" className={TAP_MD}>
              <Link href={`/dashboard/reports/securityassistant/${ctx.client}/manpower#store-${store.id}`} className={TAP_MD}>Assign reliever</Link>
            </Button>
          )}
          {fileFor && (
            <Button type="button" size="sm" variant="outline" className={TAP_MD} onClick={() => ctx.fileForGuard(store, shiftKey)}>
              File for a guard
            </Button>
          )}
        </div>
      )}
    </div>
  )
}
