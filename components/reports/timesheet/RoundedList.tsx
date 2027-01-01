'use client'

// The rounded days of one store: accept the ordered hours for the ticked ones in one press, or keep what a guard typed, day by day.
import { useState } from 'react'
import { saveDays } from '@/app/dashboard/reports/securityassistant/mcdonalds/daily-time-record/write-actions'
import { Button } from '@/components/ui/button'
import { Checkbox } from '@/components/ui/checkbox'
import { Input } from '@/components/ui/input'
import { formatShortDatePHT } from '@/lib/datetime/pht'
import { HOUR_STEP } from '@/lib/timesheet/config'
import type { FullView, RoundedDay } from '@/lib/timesheet/view'
import { TAP_ALWAYS } from '@/lib/ui/tap-target'
import { asReason, PressError, ReasonSelect, usePress, type Paint } from './press'

const keyOf = (r: RoundedDay) => `${r.guardId}|${r.date}`

export default function RoundedList({ view, onStore }: { view: FullView; onStore: Paint }) {
  const press = usePress(onStore)
  /** The ticks the person changed; the rest follow the relief. */
  const [ticks, setTicks] = useState<Record<string, boolean>>({})
  const [keeping, setKeeping] = useState<string | null>(null)
  const [reason, setReason] = useState('')
  const [note, setNote] = useState('')
  const ticked = (r: RoundedDay) => ticks[keyOf(r)] ?? r.arrived !== false
  const chosen = view.rounded.filter(ticked)
  const writes = view.canWrite && view.period?.status !== 'checked'
  const name = (r: RoundedDay) => view.names[r.guardId] ?? 'Name not on file'

  const shownOf = (r: RoundedDay) => {
    const day = view.lines.find((l) => l.guardId === r.guardId)?.days[view.dates.indexOf(r.date)]
    return { version: day?.version ?? null, value: day?.value ?? '' }
  }
  const save = (intent: Parameters<typeof saveDays>[3]) =>
    void press.run('rounded', () => saveDays(view.id, view.halfStart, press.batchFor(intent), intent), () => setKeeping(null))

  if (!view.rounded.length) return null
  return (
    <div className="space-y-2">
      <ul className="divide-y">
        {view.rounded.map((r) => (
          <li key={keyOf(r)} className="space-y-1 py-2">
            <label className={`${TAP_ALWAYS} flex items-start gap-2 break-words`}>
              {writes && (
                // tap-ok: the wrapping label is the 44px target
                <Checkbox
                  className="mt-1"
                  aria-label={`Accept ${name(r)}, ${formatShortDatePHT(r.date)}`}
                  checked={ticked(r)}
                  onCheckedChange={(v) => setTicks((was) => ({ ...was, [keyOf(r)]: v === true }))}
                />
              )}
              <span className="min-w-0">
                <span className="font-medium">{name(r)}</span>, {formatShortDatePHT(r.date)}: {r.typed} hours typed, {r.ordered} ordered.
                {r.reason ? ` Guard's reason: ${r.reason}.` : ''}
                {r.arrived === null ? '' : r.arrived ? ' The relief arrived.' : ' The relief has not arrived or not answered.'}
              </span>
            </label>
            {/* The server takes half hours only. Any other figure is set by hand in the day's own "Other hours". */}
            {writes && Number.isInteger(r.typed / HOUR_STEP) && (keeping === keyOf(r) ? (
              <div className="space-y-2">
                <p>Keeping {r.typed} hours sends this day to head office.</p>
                <ReasonSelect value={reason} onChange={setReason} />
                {reason === 'other' && (
                  <Input className={TAP_ALWAYS} aria-label="Note" placeholder="Note" maxLength={200} value={note} onChange={(e) => setNote(e.target.value)} />
                )}
                <div className="flex flex-wrap gap-2">
                  <Button
                    type="button"
                    variant="outline"
                    className={TAP_ALWAYS}
                    disabled={press.busy || !reason || (reason === 'other' && !note.trim())}
                    onClick={() => save([{ guardId: r.guardId, date: r.date, choice: 'keep', reason: asReason(reason), note: note || undefined, shown: shownOf(r) }])}
                  >
                    Keep {r.typed} and send to head office
                  </Button>
                  <Button type="button" variant="ghost" className={TAP_ALWAYS} onClick={() => setKeeping(null)}>Cancel</Button>
                </div>
              </div>
            ) : (
              <Button type="button" variant="outline" className={TAP_ALWAYS} disabled={press.busy} onClick={() => { setKeeping(keyOf(r)); setReason(''); setNote('') }}>
                Keep {r.typed}
              </Button>
            ))}
          </li>
        ))}
      </ul>
      {writes && (
        <Button
          type="button"
          variant="outline"
          className={`${TAP_ALWAYS} h-auto whitespace-normal`}
          disabled={press.busy || !chosen.length}
          onClick={() => save(chosen.map((r) => ({
            guardId: r.guardId, date: r.date, choice: 'ordered' as const, hours: r.ordered, shift: r.shift, shown: shownOf(r),
          })))}
        >
          {press.busy ? 'Saving…' : `Accept the ordered hours for ${chosen.length} ${chosen.length === 1 ? 'day' : 'days'}`}
        </Button>
      )}
      <PressError error={press.error} />
    </div>
  )
}
