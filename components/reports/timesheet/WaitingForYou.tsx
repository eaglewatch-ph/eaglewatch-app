'use client'

// The open questions of one store: those the viewer may answer first, the rest with who has them. Answer buttons only where the server said
// the viewer may answer. For two stores the other store is read too: both are shown, and both are sent back as they were shown.
import { useEffect, useState } from 'react'
import { openStore } from '@/app/dashboard/reports/securityassistant/mcdonalds/daily-time-record/actions'
import { answer, saveDays, takeBack } from '@/app/dashboard/reports/securityassistant/mcdonalds/daily-time-record/write-actions'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { formatShortDatePHT } from '@/lib/datetime/pht'
import { addBreadcrumbLazy } from '@/lib/monitoring/sentry-lazy'
import { HOUR_STEP, KNOWN_BY_LABELS, MAX_HOURS, MIN_HOURS } from '@/lib/timesheet/config'
import type { KnownBy, Shift } from '@/lib/timesheet/types'
import type { FullView, ViewDay, ViewRequest } from '@/lib/timesheet/view'
import { TAP_ALWAYS } from '@/lib/ui/tap-target'
import { dayLook } from './DayCell'
import { asReason, PressError, ReasonSelect, Select, usePress, type Paint } from './press'
import { requestWords, SHIFT_WORDS } from './ToSettle'

type Code = Parameters<typeof answer>[1]['answer']

const nameOf = (view: FullView, guardId: string) => view.names[guardId] ?? 'Name not on file'
const dayOf = (view: FullView | null, guardId: string, date: string): ViewDay | undefined =>
  view?.lines.find((l) => l.guardId === guardId)?.days[view.dates.indexOf(date)]
const shownOf = (day: ViewDay) => ({ version: day.version ?? null, value: day.value ?? '' })
const guardCount = (n: number) => `${n} ${n === 1 ? 'guard' : 'guards'}`

function Request({ view, q, onStore }: { view: FullView; q: ViewRequest; onStore: Paint }) {
  const press = usePress(onStore)
  const mayAnswer = q.mayAnswer && view.canWrite
  const otherId = q.kind === 'two_stores' && mayAnswer ? (q.other?.id ?? null) : null
  const [other, setOther] = useState<{ view: FullView | null } | null>(null)
  const [typed, setHours] = useState('')
  const [pickedShift, setShift] = useState('')
  const [reason, setReason] = useState('')
  const [knownBy, setKnownBy] = useState('')
  const [note, setNote] = useState('')

  useEffect(() => {
    if (!otherId) return
    let dropped = false
    void (async () => {
      try {
        const result = await openStore(otherId, view.halfStart)
        // A store with no page is in no read: nothing of it is shown, and it is never written.
        if (!dropped) setOther({ view: 'data' in result && result.data.level !== 'cover' ? result.data : null })
      } catch {
        // signed-out-ok: nothing is read again here; the answer buttons stay off until the other store loads
        addBreadcrumbLazy('action.rejected', 'timesheet:open-store')
      }
    })()
    return () => { dropped = true }
    // The other store is read again after each read of this one, so both are as fresh as each other.
  }, [otherId, view])

  const guard = q.guardId
  const here = guard && q.date ? dayOf(view, guard, q.date) : undefined
  const there = guard && q.date ? dayOf(other?.view ?? null, guard, q.date) : undefined
  const row = view.shifts.find((s) => s.date === q.date && s.shift === q.shift)
  const numbers = { guards: row?.taken ?? 0, hours: Math.round(((row?.claimed ?? 0) + (row?.waiting ?? 0)) * 100) / 100 }
  const waiting = view.lines.flatMap((l) => l.days.flatMap((d, i) => {
    // An approval or a refusal changes only the days that carry its need: the shift's, or this guard's fills.
    const its = q.kind === 'over_order' ? view.dates[i] === q.date && d.waitsFor?.shift === q.shift && !!d.waitsFor?.needs.includes('over_order')
      : q.kind === 'repeat_fill' ? l.guardId === guard && !!d.waitsFor?.needs.includes('repeat_fill')
      : l.guardId === guard && (!q.date || view.dates[i] === q.date)
    return d.mark === 'waiting' && its ? [`${nameOf(view, l.guardId)}, ${formatShortDatePHT(view.dates[i])}${d.held === undefined ? '' : `: ${d.held} hours`}`] : []
  }))

  const asked = q.asked !== false
  const otherName = q.other?.store ?? 'the other store'
  const homeName = asked ? 'this store' : otherName
  const awayName = asked ? otherName : 'this store'
  const homeDay = asked ? here : there
  const shift = (pickedShift || (homeDay && 'shift' in homeDay ? homeDay.shift : null) || (guard ? view.usualShift[guard] : '') || '') as Shift | ''
  const hours = Number(typed)
  const lengths = (asked ? view : other?.view)?.shifts.find((s) => s.date === q.date && s.shift === shift)?.lengths
  /** As on the day itself: hours that are not an ordered length need a reason, and so does a shift they put above its order. */
  const needsReason = (!!typed && !lengths?.includes(hours)) || !!press.error?.startsWith('Pick a reason')
  /** A day sent up with nothing behind it: as on the day itself, somebody has to say how the guard is known to have worked. */
  const asks = q.kind === 'sent_up' && !!here?.unbacked
  const noteNeeded = reason === 'other' || knownBy === 'other'
  const hoursOk = hours >= MIN_HOURS && hours <= MAX_HOURS && Number.isInteger(hours / HOUR_STEP) && !!shift &&
    (!needsReason || !!reason) && (!asks || !!knownBy) && (!noteNeeded || !!note.trim())
  /** Both stores must be on screen before an answer that decides hours. */
  const loading = q.kind === 'two_stores' && !!otherId && !other
  /** The second store, which cannot tell: it has no hours of the guard, so "there" can only mean a third store and "here" is always refused. */
  const thirdOnly = !asked && q.claimGone === null
  /** No day at the store where "here" would put the hours: only the other store can be answered. Unread, it is offered as before. */
  const noHome = thirdOnly || (q.kind === 'two_stores' && !!(asked ? view : other?.view) && (!homeDay || homeDay.mark === 'blank'))

  const send = (code: Code, withDay = false) => {
    const shown: Record<string, { version: number | null; value: string }> = {}
    // A blank day is not one the server reads: sending it as shown gets the answer refused.
    if (here && here.mark !== 'blank') shown[view.id] = shownOf(here)
    if (there && there.mark !== 'blank' && otherId) shown[otherId] = shownOf(there)
    const day = withDay && guard && q.date && shift
      ? {
          guardId: guard, date: q.date, choice: 'hours' as const, hours, shift, reason: asReason(reason), note: note || undefined,
          knownBy: asks ? (knownBy as KnownBy) : undefined,
          shown: homeDay ? shownOf(homeDay) : { version: null, value: '' },
        }
      : undefined
    void press.run(`answer-${code}`, () => answer(q.id, {
      detachmentId: view.id, halfStart: view.halfStart, answer: code, shown, shownShift: numbers, print: view.print, day,
    }))
  }
  const button = (label: string, onClick: () => void, disabled = false) => (
    <Button type="button" variant="outline" className={`${TAP_ALWAYS} h-auto whitespace-normal`} disabled={press.busy || disabled} onClick={onClick}>
      {label}
    </Button>
  )
  const hoursFields = (
    <>
      {homeDay && !('shift' in homeDay && homeDay.shift) && (
        <Select label="Shift" value={shift} options={Object.entries(SHIFT_WORDS)} onChange={setShift} />
      )}
      <label className="block space-y-1">
        <span className="block font-medium">Hours worked</span>
        <Input className={TAP_ALWAYS} type="number" step={HOUR_STEP} min={MIN_HOURS} max={MAX_HOURS} value={typed} onChange={(e) => setHours(e.target.value)} />
      </label>
      {asks && (
        <Select label="How do you know this guard worked?" value={knownBy} options={Object.entries(KNOWN_BY_LABELS)} onChange={setKnownBy} />
      )}
      {(needsReason || reason) && <ReasonSelect value={reason} onChange={setReason} />}
      {(needsReason || reason || knownBy === 'other') && (
        <label className="block space-y-1">
          <span className="block font-medium">Note{noteNeeded ? '' : ' (optional)'}</span>
          <Input className={TAP_ALWAYS} maxLength={200} value={note} onChange={(e) => setNote(e.target.value)} />
        </label>
      )}
    </>
  )

  return (
    <li className="space-y-2 py-2 break-words">
      <p className="flex flex-wrap gap-x-2">
        {guard && <span className="font-medium">{nameOf(view, guard)}</span>}
        {q.date && <span>{formatShortDatePHT(q.date)}</span>}
        {q.shift && <span>{SHIFT_WORDS[q.shift]}</span>}
      </p>
      <p>{requestWords(q)}</p>
      {q.note && <p>Note: {q.note}</p>}
      {q.kind === 'over_order' && row && (
        <p>{guardCount(numbers.guards)} and {numbers.hours} hours; ordered {guardCount(row.orderedPosts)}{row.orderedHours === null ? '' : ` and ${row.orderedHours} hours`}.</p>
      )}
      {waiting.length > 0 && <ul className="list-disc pl-5">{waiting.map((w) => <li key={w}>{w}</li>)}</ul>}
      {q.kind === 'two_stores' && (
        <div className="grid gap-2 sm:grid-cols-2">
          <div className="rounded-md border p-2">
            <p className="font-medium">This store</p>
            <p>{here ? dayLook(here).words : 'Nothing shown'}</p>
          </div>
          <div className="rounded-md border p-2">
            <p className="font-medium">{q.other?.store ?? 'Another store'}</p>
            <p>{there ? dayLook(there).words : q.other?.hours != null ? `${q.other.hours} hours` : 'Hours not shown'}</p>
          </div>
        </div>
      )}
      {other && !other.view && <p>Only this client&apos;s page changes. Correct the other store in its own DMC.</p>}

      {mayAnswer && (
        <div className="space-y-2">
          {(q.kind === 'over_order' || q.kind === 'repeat_fill') && (
            <div className="flex flex-wrap gap-2">
              {button(q.kind === 'over_order' ? `Approve ${guardCount(numbers.guards)}, ${numbers.hours} hours` : 'Approve the filled days', () => send('approve'))}
              {button('Refuse', () => send('refuse'))}
            </div>
          )}
          {q.kind === 'two_stores' && (
            q.claimGone ? (
              <>
                <p>No hours are left at another store.</p>
                {button('Close this question', () => send('gone'), loading)}
              </>
            ) : (
              <>
                {!noHome && hoursFields}
                {q.claimGone === null && (asked
                  ? <p>If no store has this guard&apos;s hours any more, close the question.</p>
                  : <p>If no third store has this guard&apos;s hours, close the question.</p>)}
                <div className="flex flex-wrap gap-2">
                  {!noHome && button(`Worked at ${homeName}`, () => send('here', true), loading || !hoursOk)}
                  {button(`Worked at ${thirdOnly ? 'a third store' : awayName}`, () => send('there'), loading)}
                  {q.claimGone === null && button('Close this question', () => send('gone'), loading)}
                </div>
              </>
            )
          )}
          {q.kind === 'sent_up' && (
            <>
              {guard && hoursFields}
              <div className="flex flex-wrap gap-2">
                {guard && button('Save these hours and close', () => send('done', true), !hoursOk)}
                {button('Done, nothing else to change', () => send('done'))}
              </div>
            </>
          )}
          {button('Not sure yet, hold', () => send('hold'))}
        </div>
      )}
      {q.takeBack && view.canWrite && button('Take it back', () => void press.run('take-back', () => takeBack(q.id)))}
      <PressError error={press.error} />
    </li>
  )
}

/** An SA's own line: its clean days are confirmed in one press, the rest one by one. */
function OwnLine({ view, guardId, onStore }: { view: FullView; guardId: string; onStore: Paint }) {
  const press = usePress(onStore)
  const line = view.lines.find((l) => l.guardId === guardId)
  if (!line || line.own || !view.canWrite || view.period?.status === 'checked') return null
  const intent = line.days.flatMap((day, i) =>
    day.version == null && !day.waitsElsewhere && ((day.mark === 'count' && !day.uncounted) || day.mark === 'off' || day.mark === 'elsewhere')
      ? [{ guardId, date: view.dates[i], choice: 'keep' as const, shown: shownOf(day) }]
      : [],
  )
  return (
    <li className="space-y-2 py-2 break-words">
      <p><span className="font-medium">{nameOf(view, guardId)}</span>: review this line, the SA&apos;s own hours.</p>
      {intent.length > 0 ? (
        <Button
          type="button"
          variant="outline"
          className={`${TAP_ALWAYS} h-auto whitespace-normal`}
          disabled={press.busy}
          onClick={() => void press.run('own-line', () => saveDays(view.id, view.halfStart, press.batchFor(intent), intent))}
        >
          {press.busy ? 'Saving…' : `This line is right (${intent.length} ${intent.length === 1 ? 'day' : 'days'})`}
        </Button>
      ) : (
        <p>Open each day that still needs something.</p>
      )}
      <PressError error={press.error} />
    </li>
  )
}

export default function WaitingForYou({ view, onStore, ownLines = [] }: { view: FullView; onStore: Paint; ownLines?: string[] }) {
  const requests = [...view.requests].sort((a, b) => Number(b.mayAnswer) - Number(a.mayAnswer))
  const lines = ownLines.filter((id) => view.lines.some((l) => l.guardId === id && !l.own))
  if (!requests.length && !lines.length) return null
  return (
    <section className="space-y-1">
      <h4 className="text-sm font-semibold">{requests.some((q) => q.mayAnswer) || lines.length ? 'Waiting for you' : 'Waiting for an answer'}</h4>
      <ul className="divide-y text-sm">
        {requests.map((q) => <Request key={q.id} view={view} q={q} onStore={onStore} />)}
        {lines.map((id) => <OwnLine key={id} view={view} guardId={id} onStore={onStore} />)}
      </ul>
    </section>
  )
}
