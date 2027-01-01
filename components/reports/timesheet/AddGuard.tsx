'use client'

// A guard who is not on the list, a reliever: picked in the app's guard picker, with the dates. The server asks the DMC's own pool again.
import { useState } from 'react'
import { addGuard } from '@/app/dashboard/reports/securityassistant/mcdonalds/daily-time-record/write-actions'
import EmployeePicker from '@/components/pickers/EmployeePicker'
import { Button } from '@/components/ui/button'
import { formatShortDatePHT } from '@/lib/datetime/pht'
import { EMPLOYEE_ACTIVE_WORKFORCE_STATUSES } from '@/lib/employee-statuses'
import type { FullView } from '@/lib/timesheet/view'
import { TAP_ALWAYS } from '@/lib/ui/tap-target'
import { PressError, Select, usePress, type Paint } from './press'

const SEARCH = { statusIn: EMPLOYEE_ACTIVE_WORKFORCE_STATUSES }

export default function AddGuard({ view, onStore }: { view: FullView; onStore: Paint }) {
  const press = usePress(onStore)
  const [open, setOpen] = useState(false)
  const [guardId, setGuardId] = useState<string | null>(null)
  const [from, setFrom] = useState(view.dates[0])
  const [to, setTo] = useState(view.dates[view.dates.length - 1])
  if (!view.canWrite || view.period?.status === 'checked') return null
  const dates = view.dates.map((d) => [d, formatShortDatePHT(d)] as const)
  return (
    <div className="space-y-2 text-sm">
      <Button type="button" variant="outline" className={TAP_ALWAYS} aria-expanded={open} onClick={() => setOpen(!open)}>
        Add guard
      </Button>
      {open && (
        <div className="space-y-2">
          <EmployeePicker name="guardId" inlineResults searchOpts={SEARCH} onChange={(e) => setGuardId(e?.id ?? null)} />
          <p className="text-muted-foreground">Not in the app? Ask HR to add the guard first.</p>
          <Select label="From" value={from} options={dates} onChange={setFrom} />
          <Select label="To" value={to} options={dates} onChange={setTo} />
          <Button
            type="button"
            variant="outline"
            className={TAP_ALWAYS}
            disabled={press.busy || !guardId || !from || !to || to < from}
            onClick={() => void press.run('add-guard', () => addGuard(view.id, view.halfStart, { guardId: guardId!, from, to }), () => setOpen(false))}
          >
            {press.busy ? 'Saving…' : 'Add to this store'}
          </Button>
          <PressError error={press.error} />
        </div>
      )}
    </div>
  )
}
