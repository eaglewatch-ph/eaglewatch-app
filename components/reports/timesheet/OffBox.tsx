'use client'

// The leftover "?" of days that are fully covered, marked off in one press.
import { useState } from 'react'
import { saveDays } from '@/app/dashboard/reports/securityassistant/mcdonalds/daily-time-record/write-actions'
import ConfirmActionDialog from '@/components/ConfirmActionDialog'
import { Button } from '@/components/ui/button'
import type { FullView } from '@/lib/timesheet/view'
import { TAP_ALWAYS } from '@/lib/ui/tap-target'
import { PressError, usePress, type Paint } from './press'

/** The most days one press takes. */
const MAX_DAYS = 200

export default function OffBox({ view, onStore }: { view: FullView; onStore: Paint }) {
  const press = usePress(onStore)
  const [asking, setAsking] = useState(false)
  const short = new Set(view.shifts.filter((s) => s.short > 0).map((s) => s.date))
  const intent = view.lines
    .filter((l) => !l.own)
    .flatMap((line) => line.days.flatMap((day, i) =>
      day.mark === 'missing' && !day.waitsElsewhere && !short.has(view.dates[i])
        ? [{ guardId: line.guardId, date: view.dates[i], choice: 'off' as const, offKind: 'day_off' as const, shown: { version: day.version ?? null, value: day.value ?? '' } }]
        : [],
    ))
    .slice(0, MAX_DAYS)
  if (!view.canWrite || view.period?.status === 'checked' || (!intent.length && !press.error)) return null
  const label = `Mark ${intent.length} ${intent.length === 1 ? 'day' : 'days'} as off`
  return (
    <div className="space-y-2">
      {intent.length > 0 && (
        <Button type="button" variant="outline" className={TAP_ALWAYS} disabled={press.busy} onClick={() => setAsking(true)}>
          {press.busy ? 'Saving…' : label}
        </Button>
      )}
      <PressError error={press.error} />
      <ConfirmActionDialog
        open={asking}
        onOpenChange={setAsking}
        title={`${label}?`}
        description="These are days with nothing on record where every shift is already covered."
        confirmLabel={label}
        onConfirm={() => {
          setAsking(false)
          void press.run('off', () => saveDays(view.id, view.halfStart, press.batchFor(intent), intent))
        }}
      />
    </div>
  )
}
