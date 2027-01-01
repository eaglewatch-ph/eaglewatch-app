'use client'

// The buttons of one opened day. Nothing is offered that the server would refuse: a viewer who may not write, the viewer's own line, a day
// that waits, a shift sent up with no guard named, and a checked store (only Keep and Use the new one).
import { useState } from 'react'
import { ask, saveDays, takeBack } from '@/app/dashboard/reports/securityassistant/mcdonalds/daily-time-record/write-actions'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { HOUR_STEP, KNOWN_BY_LABELS, MAX_HOURS, MIN_HOURS, ORDER_LENGTHS } from '@/lib/timesheet/config'
import type { KnownBy, OffKind, Shift } from '@/lib/timesheet/types'
import type { DayReply, FullView, ViewDay } from '@/lib/timesheet/view'
import { TAP_ALWAYS } from '@/lib/ui/tap-target'
import { OFF_WORDS, valueWords } from './DayCell'
import { asReason, PressError, ReasonSelect, Select, usePress, type Paint } from './press'
import { requestWords, SHIFT_WORDS } from './ToSettle'

export const OTHER_HALF_WORDS = 'Waits for head office at the other store.'

const DECIDE = new Set<ViewDay['mark']>(['missing', 'half', 'round', 'decide', 'look_again'])

const shiftOfDay = (day: ViewDay): Shift | null =>
  day.mark === 'count' || day.mark === 'round' || day.mark === 'decide' || day.mark === 'half' ? day.shift
  : day.mark === 'look_again' ? (day.saved.shift ?? day.now?.shift ?? null)
  : null

export type DayActionsProps = {
  view: FullView
  guardId: string
  date: string
  reply: DayReply
  onStore: Paint
  /** A press went through; `tookBack` so that the panel can say what came back. */
  onDone: (said: string, tookBack?: boolean) => void
  onTyped: (typed: boolean) => void
}

export default function DayActions({ view, guardId, date, reply, onStore, onDone, onTyped }: DayActionsProps) {
  const press = usePress(onStore)
  const [typed, setTyped] = useState('')
  const [pickedShift, setShift] = useState<Shift | ''>('')
  const [reason, setReason] = useState('')
  const [knownBy, setKnownBy] = useState('')
  const [note, setNote] = useState('')
  const { day, detail } = reply
  const line = view.lines.find((l) => l.guardId === guardId)
  const touch = (set: (v: string) => void) => (v: string) => {
    set(v)
    onTyped(!!v)
  }

  if (!view.canWrite) return null
  if (line?.own) return <p>Your own hours. The head SA or head office settles this line.</p>
  if (day.waitsElsewhere) return <p>{OTHER_HALF_WORDS}</p>
  if (day.mark === 'blank' || day.mark === 'coming') return null

  const at = view.dates.indexOf(date)
  const onDate = view.shifts.filter((s) => s.date === date)
  const short = onDate.filter((s) => s.short > 0)
  const shift: Shift | '' =
    pickedShift || shiftOfDay(day) || view.usualShift[guardId] || (short.length === 1 ? short[0].shift : '')
  const row = onDate.find((s) => s.shift === shift)
  const shown = { version: day.version ?? null, value: day.value ?? '' }

  if (day.mark === 'waiting') {
    const mine = view.requests.filter(
      (q) => q.date === date && (q.guardId === guardId || (!q.guardId && q.kind === 'over_order' && (!shift || q.shift === shift))),
    )
    const requests = mine.length ? mine : reply.requests
    const back = requests.find((q) => q.takeBack)
    const others = view.lines.some((l) => l.guardId !== guardId && l.days[at]?.mark === 'waiting')
    const within = day.kind === 'over_order' && row && row.taken <= row.limitPosts &&
      (row.limitHours === null || row.claimed + row.waiting <= row.limitHours)
    return (
      <div className="space-y-2">
        {!reply.requests.length && requests.map((q) => <p key={q.id}>{requestWords(q)}</p>)}
        {within && <p>This shift is within the order now. Take it back and save it again.</p>}
        {back && (
          <>
            {others && <p className="text-muted-foreground">Only your own days are taken back.</p>}
            <Button
              type="button"
              variant="outline"
              className={TAP_ALWAYS}
              disabled={press.busy}
              onClick={() => void press.run('take-back', () => takeBack(back.id), () => onDone('Taken back.', true))}
            >
              {press.busy ? 'Saving…' : 'Take it back'}
            </Button>
          </>
        )}
        <PressError error={press.error} />
      </div>
    )
  }

  // A shift sent to the head SA with no guard named takes no save on any of its days.
  const sentUp = view.requests.some((q) => q.kind === 'sent_up' && !q.guardId && q.date === date && (!shift || q.shift === shift))
  if (sentUp) return <p>This shift is with the head SA. Its days take no change until it is answered.</p>

  const checked = view.period?.status === 'checked'
  if (checked && day.mark !== 'look_again') return <p>This store is checked. Open it again to change it.</p>

  const save = (choice: 'ordered' | 'hours' | 'off' | 'keep' | 'use_new', said: string, extra: { hours?: number; offKind?: OffKind } = {}) => {
    const intent = [{
      guardId, date, choice, shift: shift || undefined, reason: asReason(reason), knownBy: (knownBy || undefined) as KnownBy | undefined,
      note: note || undefined, shown, ...extra,
    }]
    void press.run('save-day', () => saveDays(view.id, view.halfStart, press.batchFor(intent), intent), (data) => {
      onTyped(false)
      onDone(data.waiting ? `${said} Head office must agree before it counts.` : said)
    })
  }
  const send = (kind: 'two_stores' | 'sent_up', said: string) =>
    void press.run(
      'ask',
      () => ask(view.id, view.halfStart, { kind, date, guardId, reason: asReason(reason), note: note || undefined, shownDay: shown }),
      () => {
        onTyped(false)
        onDone(said)
      },
    )
  const button = (label: string, onClick: () => void, disabled = false) => (
    <Button key={label} type="button" variant="outline" className={`${TAP_ALWAYS} h-auto whitespace-normal`} disabled={press.busy || disabled} onClick={onClick}>
      {label}
    </Button>
  )

  const lengths: number[] = row ? (row.lengths ?? []) : [...ORDER_LENGTHS]
  /** A saved day that another store claims too: a matter for the two-store question, and saved hours cannot be kept. */
  const claimed = day.mark === 'look_again' && detail.elsewhere.some((e) => e.kind === 'worked')
  const noKeep = claimed && day.mark === 'look_again' && day.saved.kind === 'worked'
  const newOne = day.mark === 'look_again' && !!day.now && !day.elsewhereChanged
  const twoStores = claimed || day.mark === 'elsewhere' || (day.mark === 'decide' && day.why === 'two_stores')
  /** The shift is short of its hours: a day of it saved with a reason settles that. */
  const shiftAsks = view.items.some((i) => i.kind === 'shift_hours' && i.date === date && i.shift === shift)
  /** Nothing on record, here or anywhere: what is saved is filled by hand. */
  const filling = day.mark === 'missing'
  /** Worked hours would rest on nothing, also over a saved day off. */
  const asks = !!day.unbacked
  const full = filling && !!row && row.taken >= row.limitPosts
  const number = typed === '' ? NaN : Number(typed)
  const over = (hours: number) =>
    !!row && (!lengths.includes(hours) || (row.limitHours !== null && row.claimed + row.waiting + (filling ? hours : 0) > row.limitHours))
  const needsReason = (Number.isFinite(number) && over(number)) || (day.mark === 'round' && day.typed > day.ordered) ||
    !!press.error?.startsWith('Pick a reason')
  const saveOff = !filling || !short.length
  const unsure = asks && !knownBy
  const noteNeeded = (reason === 'other' || knownBy === 'other') && !note.trim()
  const complete = !!detail.record && (detail.record.hours !== null || ['day_off', 'absent', 'leave'].includes(detail.record.status))

  return (
    <div className="space-y-2">
      {day.mark === 'look_again' && (
        <p>
          {day.elsewhereChanged
            ? "This guard's hours at another store changed since you saved this day."
            : day.now
              ? `The guard's record now says ${valueWords(day.now).words}, you saved ${valueWords(day.saved).words}.`
              : `The guard's record is ${detail.record ? 'not complete now' : 'gone'}, you saved ${valueWords(day.saved).words}.`}
        </p>
      )}
      {day.mark === 'look_again' && (
        <div className="flex flex-wrap gap-2">
          {!noKeep && button('Keep', () => save('keep', 'Kept.'), noteNeeded)}
          {newOne && button('Use the new one', () => save('use_new', 'Saved the new record.'), noteNeeded)}
        </div>
      )}

      {checked && noKeep && <p>This store is checked. Open it again to change it.</p>}

      {!checked && !twoStores && (
        <>
          {!shiftOfDay(day) && (
            <Select label="Shift" value={shift} options={Object.entries(SHIFT_WORDS)} onChange={(s) => setShift(s as Shift)} />
          )}
          {full && (
            <p>
              Every post is taken that day.{' '}
              {view.level === 'sa' ? 'Send it to the head SA if this guard worked too.' : 'If this guard worked too, the order must go up first.'}
            </p>
          )}
          {asks && !full && (
            <Select label="How do you know this guard worked?" value={knownBy} options={Object.entries(KNOWN_BY_LABELS)} onChange={touch(setKnownBy)} />
          )}
          {!full && (
            <>
              <div className="flex flex-wrap gap-2">
                {lengths.map((n) => button(`${n} hours`, () => save('ordered', `Saved ${n} hours.`, { hours: n }), !shift || unsure || noteNeeded))}
              </div>
              <div className="flex flex-wrap items-end gap-2">
                <label className="block min-w-0 flex-1 space-y-1">
                  <span className="block font-medium">Other hours</span>
                  <Input className={TAP_ALWAYS} type="number" step={HOUR_STEP} min={MIN_HOURS} max={MAX_HOURS} value={typed} onChange={(e) => touch(setTyped)(e.target.value)} />
                </label>
                {button('Save hours', () => save('hours', `Saved ${number} hours.`, { hours: number }),
                  !shift || !Number.isFinite(number) || unsure || noteNeeded || (needsReason && !reason))}
              </div>
            </>
          )}
          {saveOff ? (
            <div className="flex flex-wrap gap-2">
              {(Object.keys(OFF_WORDS) as OffKind[]).map((k) => button(OFF_WORDS[k], () => save('off', `Saved: ${OFF_WORDS[k].toLowerCase()}.`, { offKind: k }), noteNeeded))}
            </div>
          ) : (
            <p className="text-muted-foreground">A shift is short that day: nobody can be marked off yet.</p>
          )}
          {day.version != null && complete && day.mark !== 'look_again' &&
            button("Back to the app's record", () => save('use_new', "Back to the app's record."), noteNeeded)}
        </>
      )}

      {(needsReason || shiftAsks || reason) && <ReasonSelect value={reason} onChange={touch(setReason)} />}
      {!(checked && noKeep && !newOne) && (twoStores || DECIDE.has(day.mark) || reason || knownBy) && (
        <label className="block space-y-1">
          <span className="block font-medium">Note{reason === 'other' || knownBy === 'other' ? '' : ' (optional)'}</span>
          <Input className={TAP_ALWAYS} maxLength={200} value={note} onChange={(e) => touch(setNote)(e.target.value)} />
        </label>
      )}
      {!checked && (
        <div className="flex flex-wrap gap-2">
          {twoStores && button(
            view.level === 'sa' ? 'This guard worked here' : 'Say where the guard worked',
            () => send('two_stores', view.level === 'sa' ? 'Sent to the head SA.' : 'Answer it below, under Waiting for you.'),
            noteNeeded,
          )}
          {view.level === 'sa' && DECIDE.has(day.mark) && button('Send to the head SA', () => send('sent_up', 'Sent to the head SA.'), noteNeeded)}
        </div>
      )}
      {press.busy && <p role="status">Saving…</p>}
      <PressError error={press.error} />
    </div>
  )
}
