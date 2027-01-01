'use client'

// Filling a short shift by hand: who, which shift, which days, how many hours, and how the SA knows. Only days with nothing on record
// anywhere on a shift that is still short are offered. Afterwards the press can be undone.
import { useState } from 'react'
import { saveDays, undoBatch } from '@/app/dashboard/reports/securityassistant/mcdonalds/daily-time-record/write-actions'
import { Button } from '@/components/ui/button'
import { Checkbox } from '@/components/ui/checkbox'
import { Input } from '@/components/ui/input'
import { formatShortDatePHT } from '@/lib/datetime/pht'
import { HOUR_STEP, KNOWN_BY_LABELS, MAX_HOURS, MIN_HOURS, ORDER_LENGTHS } from '@/lib/timesheet/config'
import type { KnownBy, Shift } from '@/lib/timesheet/types'
import type { FullView, ViewDay } from '@/lib/timesheet/view'
import { TAP_ALWAYS } from '@/lib/ui/tap-target'
import { asReason, PressError, ReasonSelect, Select, usePress, type Paint } from './press'
import { SHIFT_WORDS } from './ToSettle'

const WORKED = new Set<ViewDay['mark']>(['count', 'round', 'decide', 'half'])

/** Seven days in a row with work, counting the ticked ones: no day off in seven. */
function noDayOff(days: ViewDay[], dates: string[], ticked: Set<string>): boolean {
  let run = 0
  let touched = false
  for (const [i, day] of days.entries()) {
    const added = ticked.has(dates[i])
    if (!added && !WORKED.has(day.mark)) {
      run = 0
      touched = false
      continue
    }
    run += 1
    touched ||= added
    if (run >= 7 && touched) return true
  }
  return false
}

export default function FillBox({ view, onStore, start }: {
  view: FullView
  onStore: Paint
  /** The shift "Fill a guard" was pressed on. */
  start?: Shift
}) {
  const press = usePress(onStore)
  const [guardId, setGuardId] = useState('')
  const [pickedShift, setShift] = useState<Shift | ''>(start ?? '')
  const [ticks, setTicks] = useState<Record<string, boolean>>({})
  const [typed, setHours] = useState('')
  const [knownBy, setKnownBy] = useState('')
  const [reason, setReason] = useState('')
  const [note, setNote] = useState('')
  const [done, setDone] = useState<{ batch: string; words: string } | null>(null)

  const writes = view.canWrite && view.period?.status !== 'checked'
  const short = view.shifts.filter((s) => s.short > 0)
  const shorts = [...new Set(short.map((s) => s.shift))]
  const lines = view.lines.filter((l) => !l.own)
  // Offers first. An offer with no line on this store takes no hours until the guard is added.
  const offered = view.offers.flatMap((o) => (o.guardId && lines.some((l) => l.guardId === o.guardId) ? [o.guardId] : []))
  const elsewhereOffers = view.offers.filter((o) => !o.guardId || !view.lines.some((l) => l.guardId === o.guardId))
  const options = [...new Set([...offered, ...lines.map((l) => l.guardId)])].map(
    (id) => [id, `${view.names[id] ?? 'Name not on file'}${offered.includes(id) ? ' (offered)' : ''}`] as const,
  )
  const line = lines.find((l) => l.guardId === guardId)
  const shift = pickedShift || (line ? view.usualShift[guardId] : '') || (line && shorts.length === 1 ? shorts[0] : '')
  const rows = short.filter((s) => s.shift === shift && line?.days[view.dates.indexOf(s.date)]?.mark === 'missing' && !line.days[view.dates.indexOf(s.date)].waitsElsewhere)
  const silent = view.silent.find((s) => s.guardId === guardId)
  const ticked = (date: string) => ticks[date] ?? (!!silent && !silent.soundedNow)
  const dates = rows.map((s) => s.date).filter(ticked)
  const lengths = rows[0]?.lengths ?? [...ORDER_LENGTHS]
  const hours = typed ? Number(typed) : lengths.length === 1 ? lengths[0] : NaN
  const needsReason = Number.isFinite(hours) && !lengths.includes(hours)
  const needsNote = knownBy === 'other' || reason === 'other'
  const pending = !!silent && !silent.soundedNow && silent.before.every(Boolean)
  const ready = !!line && dates.length > 0 && hours >= MIN_HOURS && hours <= MAX_HOURS && !!knownBy &&
    (!needsReason || !!reason) && (!needsNote || !!note.trim())

  const reset = () => { setTicks({}); setHours(''); setKnownBy(''); setReason(''); setNote('') }
  const fill = () => {
    const intent = dates.map((date) => {
      const day = line!.days[view.dates.indexOf(date)]
      return {
        guardId, date, choice: 'hours' as const, shift: shift as Shift, hours, knownBy: knownBy as KnownBy, reason: asReason(reason),
        note: note || undefined, shown: { version: day.version ?? null, value: day.value ?? '' },
      }
    })
    void press.run('fill', () => saveDays(view.id, view.halfStart, press.batchFor(intent), intent), (data) => {
      setDone({
        batch: data.batch,
        words: `${data.saved} ${data.saved === 1 ? 'day' : 'days'} filled.${data.waiting ? ' Head office must agree before they count.' : ''}`,
      })
      setGuardId('')
      reset()
    })
  }
  const undo = (batch: string) =>
    void press.run('undo', () => undoBatch(view.id, view.halfStart, batch), () => setDone({ batch: '', words: 'Undone.' }))

  if (!done && (!writes || !short.length)) return null
  return (
    <section className="space-y-2 text-sm">
      {done && (
        <p role="status" className="flex flex-wrap items-center gap-2">
          <span>{done.words}</span>
          {done.batch && (
            <Button type="button" variant="outline" className={TAP_ALWAYS} disabled={press.busy} onClick={() => undo(done.batch)}>Undo</Button>
          )}
        </p>
      )}
      {writes && short.length > 0 && (
        <>
          <h4 className="font-semibold">Fill a guard</h4>
          <Select label="Guard" value={guardId} options={options} onChange={(id) => { setGuardId(id); setShift(start ?? ''); reset(); setDone(null) }} />
          {elsewhereOffers.length > 0 && (
            <p className="break-words text-muted-foreground">
              Also usual here, not on the list: {elsewhereOffers.map((o) => o.name).join(', ')}. Add the guard first; one who is not in the app cannot be added.
            </p>
          )}
          {line && (
            <>
              <Select label="Shift" value={shift} options={shorts.map((s) => [s, SHIFT_WORDS[s]] as const)} onChange={(s) => { setShift(s as Shift); setTicks({}) }} />
              {shift && !rows.length && <p className="text-muted-foreground">No short day of this shift is open for this guard.</p>}
              <ul>
                {rows.map((s) => (
                  <li key={s.date}>
                    <label className={`${TAP_ALWAYS} flex items-center gap-2`}>
                      {/* tap-ok: the wrapping label is the 44px target */}
                      <Checkbox checked={ticked(s.date)} onCheckedChange={(v) => setTicks((was) => ({ ...was, [s.date]: v === true }))} />
                      {formatShortDatePHT(s.date)}
                    </label>
                  </li>
                ))}
              </ul>
              <label className="block space-y-1">
                <span className="block font-medium">Hours per day</span>
                <Input
                  className={TAP_ALWAYS} type="number" step={HOUR_STEP} min={MIN_HOURS} max={MAX_HOURS}
                  value={typed || (lengths.length === 1 ? String(lengths[0]) : '')} onChange={(e) => setHours(e.target.value)}
                />
              </label>
              {needsReason && <ReasonSelect value={reason} onChange={setReason} />}
              <Select label="How do you know this guard worked?" value={knownBy} options={Object.entries(KNOWN_BY_LABELS)} onChange={setKnownBy} />
              <label className="block space-y-1">
                <span className="block font-medium">Note{needsNote ? '' : ' (optional)'}</span>
                <Input className={TAP_ALWAYS} maxLength={200} value={note} onChange={(e) => setNote(e.target.value)} />
              </label>
              {noDayOff(line.days, view.dates, new Set(dates)) && <p>This leaves the guard no day off in seven.</p>}
              {pending && <p>Head office must agree before these days count.</p>}
              <Button type="button" variant="outline" className={`${TAP_ALWAYS} h-auto whitespace-normal`} disabled={press.busy || !ready} onClick={fill}>
                {press.busy ? 'Saving…' : `Fill ${dates.length} ${dates.length === 1 ? 'day' : 'days'}${Number.isFinite(hours) ? `, ${dates.length * hours} hours` : ''}`}
              </Button>
            </>
          )}
        </>
      )}
      <PressError error={press.error} />
    </section>
  )
}
