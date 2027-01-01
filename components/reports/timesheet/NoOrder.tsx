'use client'

// A store with no order on file is asked once per half month how long its shifts are.
import { useState } from 'react'
import { setNoOrder } from '@/app/dashboard/reports/securityassistant/mcdonalds/daily-time-record/write-actions'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { HOUR_STEP, MAX_HOURS, MIN_HOURS } from '@/lib/timesheet/config'
import type { FullView } from '@/lib/timesheet/view'
import { TAP_ALWAYS } from '@/lib/ui/tap-target'
import { PressError, usePress, type Paint } from './press'
import { SHIFT_WORDS } from './ToSettle'

export default function NoOrder({ view, onStore }: { view: FullView; onStore: Paint }) {
  const press = usePress(onStore)
  const [hours, setHours] = useState({ DS: '', NS: '' })
  const [reason, setReason] = useState('')
  const asked = (['DS', 'NS'] as const).filter((k) => view.shifts.some((s) => s.shift === k && s.orderedPosts > 0 && s.orderedHours === null))
  if (!view.canWrite || view.period?.status === 'checked' || !asked.length) return null
  // A shift it does not ask about keeps what was saved: a null would clear it.
  const saved = { DS: view.noOrder.ds, NS: view.noOrder.ns }
  const length = (k: 'DS' | 'NS') => (asked.includes(k) ? Number(hours[k]) : saved[k])
  const ready = asked.every((k) => {
    const n = Number(hours[k])
    return n >= MIN_HOURS && n <= MAX_HOURS && Number.isInteger(n / HOUR_STEP)
  })
  return (
    <div className="space-y-2">
      {asked.map((k) => (
        <label key={k} className="block space-y-1">
          <span className="block font-medium">{SHIFT_WORDS[k]}: hours per guard</span>
          <Input
            className={TAP_ALWAYS} type="number" step={HOUR_STEP} min={MIN_HOURS} max={MAX_HOURS} value={hours[k]}
            onChange={(e) => setHours((was) => ({ ...was, [k]: e.target.value }))}
          />
        </label>
      ))}
      <label className="block space-y-1">
        <span className="block font-medium">How you know (optional)</span>
        <Input className={TAP_ALWAYS} maxLength={200} value={reason} onChange={(e) => setReason(e.target.value)} />
      </label>
      <Button
        type="button"
        variant="outline"
        className={TAP_ALWAYS}
        disabled={press.busy || !ready}
        onClick={() => void press.run('no-order', () => setNoOrder(view.id, view.halfStart, { ds: length('DS'), ns: length('NS'), reason: reason || null, print: view.print }))}
      >
        {press.busy ? 'Saving…' : 'Save the shift lengths'}
      </Button>
      <PressError error={press.error} />
    </div>
  )
}
