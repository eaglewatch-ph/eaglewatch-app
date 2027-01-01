'use client'

// One opened day: what it says, the buttons that settle it, the record beside the clock and the order, who set it, and the sound-off. A sheet from the
// bottom on a phone, a box beside the cell on a laptop. The sound-off card is a window of its own, so the panel steps aside for it.
import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react'
import { openDay, openStore } from '@/app/dashboard/reports/securityassistant/mcdonalds/daily-time-record/actions'
import { PhtDate } from '@/components/datetime/PhtDate'
import { PhtDateTime } from '@/components/datetime/PhtDateTime'
import { PhtTime } from '@/components/datetime/PhtTime'
import ConfirmActionDialog from '@/components/ConfirmActionDialog'
import SoundoffCellCard from '@/components/reports/dmc/SoundoffCellCard'
import { Button } from '@/components/ui/button'
import { LoadFailedAlert } from '@/components/ui/load-failed-alert'
import { Popover, PopoverAnchor, PopoverContent } from '@/components/ui/popover'
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from '@/components/ui/sheet'
import { formatShortDatePHT } from '@/lib/datetime/pht'
import { addBreadcrumbLazy } from '@/lib/monitoring/sentry-lazy'
import { KNOWN_BY_LABELS, REASON_LABELS } from '@/lib/timesheet/config'
import { halfOf } from '@/lib/timesheet/half-month'
import type { How } from '@/lib/timesheet/types'
import type { DayDetail, DayHistory, DayReply, FullView, OneDayStore, RecordTime, StoreView } from '@/lib/timesheet/view'
import { actionFailureText } from '@/lib/ui/failure-text'
import { TAP_ALWAYS } from '@/lib/ui/tap-target'
import DayActions from './DayActions'
import { dayLook, valueWords } from './DayCell'
import type { Paint } from './press'
import { requestWords, SHIFT_WORDS } from './ToSettle'

const PATH = '/dashboard/reports/securityassistant/mcdonalds/daily-time-record'
/** Nobody edits or deletes a sound-off from this page. The empty user id matters: the card lets a sound-off's own submitter edit it. */
const READ_ONLY = { userId: '', isAdmin: false, saDetachmentIds: [], ownEmployeeIds: [] }

const HOW_WORDS: Record<How, string> = {
  record: 'Accepted from the record',
  rounded: 'Rounded to the ordered hours',
  kept: 'Kept as saved',
  changed: 'Changed by hand',
  filled: 'Filled in by hand',
  new_record: 'Taken from the new record',
}
const HISTORY_WORDS: Record<string, string> = {
  save: 'Saved', check: 'Checked', undo: 'Undone', take_back: 'Taken back', merge_dropped: 'Set aside when stores were merged',
}

const timeWords = (at: RecordTime): ReactNode =>
  at === null ? 'None on record' : at === 'not_recorded' ? 'time not recorded' : <PhtTime value={at} />

const orderText = ({ posts, hours }: DayDetail['orders'][number]) =>
  !posts ? 'No post ordered'
    : `${posts} ${posts === 1 ? 'guard' : 'guards'}, ${hours === null ? 'hours not known (no order on file)' : `${hours} hours`}`

function Facts({ detail }: { detail: DayDetail }) {
  const { record, orders, relief, set, elsewhere } = detail
  const facts: [string, ReactNode][] = [
    ["Hours on the app's record", !record ? 'No record at this store' : record.hours === null ? 'None' : `${record.hours} hours`],
    ['Hours on the clock', record?.clock != null ? `${record.clock} hours` : 'Not known'],
    ['Start', timeWords(record?.start ?? null)],
    ['End', timeWords(record?.end ?? null)],
    ...orders.map((o): [string, ReactNode] => [`Ordered, ${SHIFT_WORDS[o.shift].toLowerCase()}`, orderText(o)]),
    ...(relief
      ? [['Relief', `${relief.arrived ? 'Arrived' : 'Not arrived, or not answered'}${relief.reason ? `. ${relief.reason}` : ''}`] as [string, ReactNode]]
      : []),
  ]
  return (
    <>
      {elsewhere.map((e, i) => (
        <p key={i}>
          {e.store
            ? `At ${e.store} that day${e.kind === 'worked' ? '' : ', recorded as off'}.`
            : e.kind === 'worked' ? 'Also has hours at another store that day.' : 'Also recorded as off at another store that day.'}
        </p>
      ))}
      <dl className="space-y-1">
        {facts.map(([label, value]) => (
          <div key={label} className="flex flex-wrap justify-between gap-x-3">
            <dt className="text-muted-foreground">{label}</dt>
            <dd className="min-w-0 break-words font-medium">{value}</dd>
          </div>
        ))}
      </dl>
      {set && (
        <div className="space-y-1">
          <p>
            {HOW_WORDS[set.how]} by {set.by ?? 'Name not on file'} on <PhtDateTime value={set.at} preset="medium" />.
          </p>
          {set.reason && <p>Reason: {REASON_LABELS[set.reason]}.</p>}
          {set.knownBy && <p>How they know: {KNOWN_BY_LABELS[set.knownBy]}.</p>}
          {set.note && <p className="break-words">Note: {set.note}</p>}
        </div>
      )}
    </>
  )
}

function History({ rows }: { rows: DayHistory[] }) {
  if (!rows.length) return null
  return (
    <section className="space-y-1">
      <h4 className="font-semibold">History</h4>
      <ul className="divide-y">
        {rows.map((h, i) => (
          <li key={i} className="space-y-1 py-1 break-words">
            <p>
              {HISTORY_WORDS[h.action] ?? (h.action.startsWith('answer') ? 'Answered' : 'Changed')} by {h.by ?? 'Name not on file'} on{' '}
              <PhtDateTime value={h.at} preset="medium" />
            </p>
            <p className="text-muted-foreground">
              {[
                h.kind ? valueWords({ kind: h.kind, hours: h.hours }).words : null,
                h.shift ? SHIFT_WORDS[h.shift].toLowerCase() : null,
                h.reason ? REASON_LABELS[h.reason] : null,
                h.knownBy ? KNOWN_BY_LABELS[h.knownBy] : null,
                h.note,
              ].filter(Boolean).join(' · ')}
            </p>
          </li>
        ))}
      </ul>
    </section>
  )
}

export type DayPanelProps = {
  /** The opened store, or One day's slice of it: then the store is read here, for its buttons. */
  view: StoreView | OneDayStore
  /** A press on this day changed the store. */
  onStore: Paint
  /** Goes to the next day to settle; absent where there is none. */
  onNext?: () => void
  storeName: string
  guardId: string
  date: string
  /** The cell or row that was pressed: the box sits beside it and focus returns to it. */
  anchor: HTMLElement
  phone: boolean
  onClose: () => void
}

export default function DayPanel({ view, storeName, guardId, date, anchor, phone, onClose, onStore, onNext }: DayPanelProps) {
  const [reply, setReply] = useState<DayReply | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [attempt, setAttempt] = useState(0)
  const [card, setCard] = useState(false)
  const cardOpen = useRef(false)
  const anchorRef = useRef(anchor)
  const [read, setRead] = useState<FullView | null>(null)
  const [said, setSaid] = useState<string | null>(null)
  const tookBack = useRef(false)
  const [typed, setTyped] = useState(false)
  const [leaving, setLeaving] = useState<(() => void) | null>(null)
  const full = 'canWrite' in view ? (view.level === 'cover' ? null : view) : read
  const needsStore = !('canWrite' in view) && view.level !== 'cover'

  useEffect(() => {
    if (!needsStore) return
    let dropped = false
    void (async () => {
      try {
        const result = await openStore(view.id, halfOf(date))
        if (!dropped && 'data' in result && result.data.level !== 'cover') setRead(result.data)
      } catch {
        // signed-out-ok: no button is offered without the store; the day's own read says what is wrong
        addBreadcrumbLazy('action.rejected', 'timesheet:open-store')
      }
    })()
    return () => { dropped = true }
  }, [needsStore, view.id, date, attempt])

  useEffect(() => {
    anchorRef.current = anchor
    cardOpen.current = card
  }, [anchor, card])

  useEffect(() => {
    let dropped = false
    void (async () => {
      try {
        const result = await openDay(view.id, guardId, date)
        if (dropped) return
        if ('error' in result) setError(result.error)
        else {
          setReply(result.data)
          const back = result.data.day
          // After Take it back: say which value came back.
          if (tookBack.current && back.version != null) setSaid(`Back to ${dayLook(back).words.replace(/\.$/, '')}, as you saved before.`)
          tookBack.current = false
        }
      } catch (e) {
        addBreadcrumbLazy('action.rejected', 'timesheet:open-day')
        // signed-out-ok: nothing is read again here; the signed-out note replaces the retry wording
        if (!dropped) setError(actionFailureText(e, "Couldn't load this day. Check your connection and try again."))
      }
    })()
    return () => { dropped = true }
  }, [view.id, guardId, date, attempt])

  const retry = useCallback(() => {
    setError(null)
    setReply(null)
    setAttempt((n) => n + 1)
  }, [])

  const painted: Paint = (store) => {
    if (store && store.level !== 'cover') {
      setRead(store)
      const now = store.lines.find((l) => l.guardId === guardId)?.days[store.dates.indexOf(date)]
      const requests = store.requests.filter((q) => q.guardId === guardId && (q.date === null || q.date === date))
      if (now) setReply((was) => was && { ...was, day: now, requests })
    }
    onStore(store)
    // The day is read again for the rest: its record, who set it and its history.
    setAttempt((n) => n + 1)
  }
  const done = (words: string, back?: boolean) => {
    tookBack.current = !!back
    setSaid(words)
    setTyped(false)
  }
  /** Closing with something typed and not saved asks first. */
  const leave = (go: () => void) => (typed ? setLeaving(() => go) : go())
  const close = () => leave(onClose)

  const day = reply?.day
  const name = view.names[guardId] ?? 'Name not on file'
  const ids = reply?.soundoffIds

  const returnFocus = (e: Event) => {
    e.preventDefault()
    // Only when nothing else has the focus by now: taken from the panel of the next day, it would close that one.
    const taken = document.activeElement && document.activeElement !== document.body
    if (!cardOpen.current && !taken) anchorRef.current.focus()
  }

  const body = (
    <div className="space-y-3 text-sm">
      {error ? (
        <LoadFailedAlert what="this day" error={error} onRetry={retry} />
      ) : !reply ? (
        <p role="status" className="text-muted-foreground">Loading the day…</p>
      ) : (
        <>
          {day && <p className="font-semibold">{dayLook(day).words}.</p>}
          {day?.mark === 'look_again' && (
            <p>
              On record now: {day.now ? valueWords(day.now).words : 'nothing complete'}.
              {day.elsewhereChanged ? ' The hours at another store changed.' : ''}
            </p>
          )}
          {reply.unclear && <p>The app is not sure this guard is here.</p>}
          {reply.requests.map((q) => <p key={q.id}>{requestWords(q)}</p>)}
          {said && <p role="status" className="font-semibold">{said}</p>}
          {full && (
            <DayActions
              key={`${reply.day.value}|${reply.day.version}`}
              view={full}
              guardId={guardId}
              date={date}
              reply={reply}
              onStore={painted}
              onDone={done}
              onTyped={setTyped}
            />
          )}
          {onNext && (
            <Button type="button" variant="outline" className={TAP_ALWAYS} onClick={() => leave(onNext)}>Next day to settle</Button>
          )}
          <Facts detail={reply.detail} />
          {ids && (ids.start || ids.end || ids.dayOff) ? (
            <Button type="button" variant="outline" className={TAP_ALWAYS} onClick={() => setCard(true)}>
              Start and End: photo and place
            </Button>
          ) : (
            <p className="text-muted-foreground">No sound-off filed at this store for this day.</p>
          )}
          <History rows={reply.history} />
        </>
      )}
    </div>
  )
  const label = `${name}, ${formatShortDatePHT(date)}`
  const where = <><PhtDate ymd={date} /> · {storeName}</>

  return (
    <>
      {phone ? (
        <Sheet open={!card} onOpenChange={(open) => { if (!open) close() }}>
          <SheetContent side="bottom" className="max-h-[85dvh] gap-0 overflow-y-auto" onCloseAutoFocus={returnFocus}>
            <SheetHeader className="pr-14">
              <SheetTitle className="break-words">{name}</SheetTitle>
              <SheetDescription className="break-words">{where}</SheetDescription>
            </SheetHeader>
            <div className="px-4 pb-4">{body}</div>
          </SheetContent>
        </Sheet>
      ) : (
        <Popover open={!card} onOpenChange={(open) => { if (!open) close() }}>
          <PopoverAnchor virtualRef={anchorRef} />
          <PopoverContent
            side="right"
            align="start"
            collisionPadding={8}
            aria-label={label}
            className="max-h-[var(--radix-popover-content-available-height)] w-[min(22rem,calc(100vw-2rem))] space-y-3 overflow-y-auto"
            onCloseAutoFocus={returnFocus}
          >
            <div className="flex items-start justify-between gap-2">
              <div className="min-w-0">
                <h3 className="break-words text-base font-semibold">{name}</h3>
                <p className="break-words text-sm text-muted-foreground">{where}</p>
              </div>
              <Button type="button" variant="outline" className={TAP_ALWAYS} onClick={close}>Close</Button>
            </div>
            {body}
          </PopoverContent>
        </Popover>
      )}
      <ConfirmActionDialog
        open={!!leaving}
        onOpenChange={(open) => { if (!open) setLeaving(null) }}
        title="Leave without saving?"
        description="What you typed on this day is not saved."
        confirmLabel="Leave"
        cancelLabel="Keep editing"
        onConfirm={() => {
          const go = leaving
          setLeaving(null)
          setTyped(false)
          go?.()
        }}
      />
      {card && ids && (
        <SoundoffCellCard
          target={{
            guardName: name, workDate: date, detachmentName: storeName, flagType: null, guardId, detachmentId: view.id,
            soundoffIds: ids, surface: 'reports-sa', dtrStatus: reply.detail.record?.status,
          }}
          revalidatePath={PATH}
          hideDtrFooter
          viewer={READ_ONLY}
          onClose={(refresh) => {
            setCard(false)
            if (refresh) retry()
          }}
        />
      )}
    </>
  )
}
