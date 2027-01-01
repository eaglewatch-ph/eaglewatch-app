'use client'

// One date for all listed stores, for the daily round.
import { useCallback, useEffect, useState } from 'react'
import { ChevronLeft, ChevronRight } from 'lucide-react'
import { loadOneDay } from '@/app/dashboard/reports/securityassistant/mcdonalds/daily-time-record/actions'
import { PhtDate } from '@/components/datetime/PhtDate'
import { Button } from '@/components/ui/button'
import { LoadFailedAlert } from '@/components/ui/load-failed-alert'
import { Panel } from '@/components/ui/panel'
import { addDaysPHT, formatShortDatePHT } from '@/lib/datetime/pht'
import { addBreadcrumbLazy } from '@/lib/monitoring/sentry-lazy'
import type { ListStore } from '@/lib/timesheet/filters'
import { halfDates } from '@/lib/timesheet/half-month'
import type { OneDayStore } from '@/lib/timesheet/view'
import { useIsMobile } from '@/lib/use-is-mobile'
import { actionFailureText } from '@/lib/ui/failure-text'
import { TAP_ICON_MD } from '@/lib/ui/tap-target'
import { DayRow } from './DayCell'
import DayPanel from './DayPanel'
import { shiftFigure } from './shift-figure'
import { SHIFT_WORDS, shiftWaitWords } from './ToSettle'

type Picked = { view: OneDayStore; storeName: string; guardId: string; anchor: HTMLElement }

function StoreOnDay({ view, storeName, onPick }: { view: OneDayStore; storeName: string; onPick: (picked: Picked) => void }) {
  return (
    <Panel title={view.level === 'cover' ? `${storeName} (covered, read only)` : storeName} className="space-y-2 text-sm">
      {view.level !== 'cover' &&
        view.shifts.map((s) => {
          const figure = shiftFigure(view, s)
          const words = [figure.hours === null ? null : `${figure.hours} hours`, figure.flag, shiftWaitWords(figure.waits)]
            .filter(Boolean)
            .join(', ')
          return words ? <p key={s.shift}>{SHIFT_WORDS[s.shift]}: {words}</p> : null
        })}
      {!view.lines.length && <p className="text-muted-foreground">No guard on this store that day.</p>}
      <ul className="space-y-2">
        {view.lines.map((line) => {
          const name = view.names[line.guardId] ?? 'Name not on file'
          return (
            <li key={line.guardId}>
              <DayRow
                label={line.unclear ? `${name} (the app is not sure this guard is here)` : name}
                name={`${name}, ${formatShortDatePHT(view.date)}`}
                day={line.day}
                onOpen={(anchor) => onPick({ view, storeName, guardId: line.guardId, anchor })}
              />
            </li>
          )
        })}
      </ul>
    </Panel>
  )
}

/**
 * Keyed on half month and date by the page, so each date starts from nothing. It reads only the stores the filters leave that are not
 * read yet, one read at a time: a filter change never reads a store twice.
 */
function Stores({ half, date, stores }: { half: string; date: string; stores: ListStore[] }) {
  /** By id, every store asked for. null: nothing to show for it. */
  const [read, setRead] = useState<ReadonlyMap<string, OneDayStore | null>>(new Map())
  /** The ids being read, joined; empty when no read is running. */
  const [asking, setAsking] = useState('')
  const [error, setError] = useState<string | null>(null)
  const [attempt, setAttempt] = useState(0)
  const [picked, setPicked] = useState<Picked | null>(null)
  const phone = useIsMobile()

  const missing = stores.flatMap((store) => (read.has(store.id) ? [] : [store.id])).join()
  // Ask for what is missing. A read that did not load is given up as soon as the filters ask for something else.
  if (asking ? error !== null && missing !== asking : missing) {
    setError(null)
    setAsking(missing)
  }

  useEffect(() => {
    if (!asking) return
    let dropped = false
    void (async () => {
      try {
        const ids = asking.split(',')
        const result = await loadOneDay(half, date, ids)
        if (dropped) return
        if ('error' in result) return setError(result.error)
        setRead((was) => new Map([...was, ...ids.map((id) => [id, null] as const), ...result.data.map((v) => [v.id, v] as const)]))
        setAsking('')
      } catch (e) {
        addBreadcrumbLazy('action.rejected', 'timesheet:one-day')
        // signed-out-ok: nothing is read again here; the signed-out note replaces the retry wording
        if (!dropped) setError(actionFailureText(e, "Couldn't load this day. Check your connection and try again."))
      }
    })()
    return () => { dropped = true }
  }, [half, date, asking, attempt])

  const retry = useCallback(() => {
    setError(null)
    setAttempt((n) => n + 1)
  }, [])

  const shown = stores.flatMap((store) => {
    const view = read.get(store.id)
    return view ? [{ store, view }] : []
  })
  return (
    <div className="space-y-4">
      {error ? (
        <LoadFailedAlert what="this day" error={error} onRetry={retry} />
      ) : missing ? (
        <p role="status" className="text-sm text-muted-foreground">Loading the stores…</p>
      ) : (
        !shown.length && <p className="text-sm text-muted-foreground">No store to show for this day.</p>
      )}
      {shown.map(({ store, view }) => <StoreOnDay key={store.id} view={view} storeName={store.name} onPick={setPicked} />)}
      {picked && (
        <DayPanel
          key={`${picked.view.id}:${picked.guardId}`}
          {...picked}
          date={date}
          phone={phone}
          onStore={() => {
            // This store is read again; the others stay.
            setRead((was) => new Map([...was].filter(([id]) => id !== picked.view.id)))
            setAsking('')
          }}
          onClose={() => setPicked(null)}
        />
      )}
    </div>
  )
}

export default function OneDayView({ half, date, stores, onDate }: {
  half: string
  date: string
  /** The stores the filters leave, in the list's order. */
  stores: ListStore[]
  onDate: (date: string) => void
}) {
  const dates = halfDates(half)
  return (
    <div className="space-y-4">
      <div className="flex items-center gap-2">
        <Button type="button" variant="outline" size="icon" className={TAP_ICON_MD} aria-label="Previous day" disabled={date <= dates[0]} onClick={() => onDate(addDaysPHT(date, -1))}>
          <ChevronLeft aria-hidden="true" />
        </Button>
        <p className="text-base font-semibold"><PhtDate ymd={date} /></p>
        <Button type="button" variant="outline" size="icon" className={TAP_ICON_MD} aria-label="Next day" disabled={date >= dates[dates.length - 1]} onClick={() => onDate(addDaysPHT(date, 1))}>
          <ChevronRight aria-hidden="true" />
        </Button>
      </div>
      <Stores key={`${half}:${date}`} half={half} date={date} stores={stores} />
    </div>
  )
}
