'use client'

// A guard who is not on the list, a reliever: picked in the app's guard picker, with the dates. The server asks the DMC's own pool again.
// Above it, the guards already added by hand, each with the way back.
import { useMemo, useState } from 'react'
import { addGuard, removeGuard } from '@/app/dashboard/reports/securityassistant/mcdonalds/daily-time-record/write-actions'
import EmployeePicker from '@/components/pickers/EmployeePicker'
import { Button } from '@/components/ui/button'
import { formatShortDatePHT } from '@/lib/datetime/pht'
import { EMPLOYEE_ON_DUTY_COUNTED_STATUSES, EMPLOYEE_OUT_GUARD_TRACKER_STATUSES } from '@/lib/employee-statuses'
import type { FullView } from '@/lib/timesheet/view'
import { TAP_ALWAYS } from '@/lib/ui/tap-target'
import { PressError, Select, usePress, type Paint } from './press'

/** The statuses of the DMC's pool (loadDmcGuardPool), which the server asks again. */
const POOL_STATUSES = [...EMPLOYEE_ON_DUTY_COUNTED_STATUSES, ...EMPLOYEE_OUT_GUARD_TRACKER_STATUSES]

/** The group's reliever (slot 5), when not on the list: that guard may belong to another client, so the search does not find them. A usual guard
 *  of slots 1 to 4 who belongs to another client is refused by the server, and one of this client is found by the search. */
function relievers(view: FullView) {
  const onList = new Set(view.lines.map((l) => l.guardId))
  const found = new Map(view.offers.flatMap((o) => (o.slot === 5 && o.guardId && !onList.has(o.guardId) ? [[o.guardId, o.name] as const] : [])))
  return [...found].map(([employeeId, name]) => ({ employeeId, name }))
}

function Added({ view, add, onStore }: { view: FullView; add: FullView['added'][number]; onStore: Paint }) {
  const press = usePress(onStore)
  const name = view.names[add.guardId] ?? 'Name not on file'
  return (
    <li className="space-y-1 py-2 break-words">
      <div className="flex flex-wrap items-center gap-2">
        <p className="min-w-0 flex-1">
          <span className="font-medium">{name}</span>, {formatShortDatePHT(add.from)}
          {add.to !== add.from && ` to ${formatShortDatePHT(add.to)}`}
        </p>
        <Button
          type="button"
          variant="outline"
          className={TAP_ALWAYS}
          aria-label={`Take off ${name}`}
          disabled={press.busy}
          onClick={() => void press.run('take-off', () => removeGuard(view.id, view.halfStart, add.id))}
        >
          {press.busy ? 'Saving…' : 'Take off'}
        </Button>
      </div>
      <PressError error={press.error} />
    </li>
  )
}

export default function AddGuard({ view, onStore }: { view: FullView; onStore: Paint }) {
  const press = usePress(onStore)
  const [open, setOpen] = useState(false)
  const [guardId, setGuardId] = useState<string | null>(null)
  const [from, setFrom] = useState(view.dates[0])
  const [to, setTo] = useState(view.dates[view.dates.length - 1])
  // The picker searches again whenever this object changes.
  const search = useMemo(() => ({ statusIn: POOL_STATUSES, excludePlaceholders: true, clientId: view.clientId }), [view.clientId])
  if (!view.canWrite || view.period?.status === 'checked') return null
  /** The picker comes back blank, so the guard picked before goes with the box. */
  const show = (next: boolean) => { setOpen(next); setGuardId(null) }
  const dates = view.dates.map((d) => [d, formatShortDatePHT(d)] as const)
  // Nobody settles their own line.
  const added = view.added.filter((a) => !view.ownGuards.includes(a.guardId))
  return (
    <div className="space-y-2 text-sm">
      {added.length > 0 && (
        <section className="space-y-1">
          <h4 className="font-semibold">Added by hand</h4>
          <ul className="divide-y">
            {added.map((a) => <Added key={a.id} view={view} add={a} onStore={onStore} />)}
          </ul>
        </section>
      )}
      <Button type="button" variant="outline" className={TAP_ALWAYS} aria-expanded={open} onClick={() => show(!open)}>
        Add guard
      </Button>
      {open && (
        <div className="space-y-2">
          <EmployeePicker
            name="guardId"
            inlineResults
            searchOpts={search}
            suggestions={relievers(view)}
            suggestionsLabel="The group's reliever"
            onChange={(e) => setGuardId(e?.id ?? null)}
          />
          <p className="text-muted-foreground">Not in the app? Ask HR to add the guard first.</p>
          <Select label="From" value={from} options={dates} onChange={setFrom} />
          <Select label="To" value={to} options={dates} onChange={setTo} />
          <Button
            type="button"
            variant="outline"
            className={TAP_ALWAYS}
            disabled={press.busy || !guardId || !from || !to || to < from}
            onClick={() => void press.run('add-guard', () => addGuard(view.id, view.halfStart, { guardId: guardId!, from, to }), () => show(false))}
          >
            {press.busy ? 'Saving…' : 'Add to this store'}
          </Button>
          <PressError error={press.error} />
        </div>
      )}
    </div>
  )
}
