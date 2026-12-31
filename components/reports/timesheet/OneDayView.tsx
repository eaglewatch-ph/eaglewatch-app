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
import type { StoreView } from '@/lib/timesheet/view'
import { useIsMobile } from '@/lib/use-is-mobile'
import { actionFailureText } from '@/lib/ui/failure-text'
import { TAP_ICON_MD } from '@/lib/ui/tap-target'
import { DayRow } from './DayCell'
import DayPanel from './DayPanel'
import { shiftFigure } from './shift-figure'
import { SHIFT_WORDS } from './ToSettle'

type Picked = { view: StoreView; storeName: string; guardId: string; anchor: HTMLElement }

function StoreOnDay({ view, storeName, onPick }: { view: StoreView; storeName: string; onPick: (picked: Picked) => void }) {
  const date = view.dates[0]
  const lines = view.lines.filter((l) => l.days[0].mark !== 'blank')
  return (
    <Panel title={view.level === 'cover' ? `${storeName} (covered, read only)` : storeName} className="space-y-2 text-sm">
      {view.level !== 'cover' &&
        view.shifts.map((s) => {
          const figure = shiftFigure(view, s)
          const words = [figure.hours === null ? null : `${figure.hours} hours`, figure.flag, figure.waits ? 'sent to the head SA, waiting' : null]
            .filter(Boolean)
            .join(', ')
          return words ? <p key={s.shift}>{SHIFT_WORDS[s.shift]}: {words}</p> : null
        })}
      {!lines.length && <p className="text-muted-foreground">No guard on this store that day.</p>}
      <ul className="space-y-2">
        {lines.map((line) => {
          const name = view.names[line.guardId] ?? 'Name not on file'
          return (
            <li key={line.guardId}>
              <DayRow
                label={line.unclear ? `${name} (the app is not sure this guard is here)` : name}
                name={`${name}, ${formatShortDatePHT(date)}`}
                day={line.days[0]}
                onOpen={(anchor) => onPick({ view, storeName, guardId: line.guardId, anchor })}
              />
            </li>
          )
        })}
      </ul>
    </Panel>
  )
}

/** Keyed on half month and date by the page, so each date starts from nothing. */
function Stores({ half, date, stores }: { half: string; date: string; stores: ListStore[] }) {
  const [views, setViews] = useState<StoreView[] | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [attempt, setAttempt] = useState(0)
  const [picked, setPicked] = useState<Picked | null>(null)
  const phone = useIsMobile()

  useEffect(() => {
    let dropped = false
    void (async () => {
      try {
        const result = await loadOneDay(half, date)
        if (dropped) return
        if ('error' in result) setError(result.error)
        else setViews(result.data)
      } catch (e) {
        addBreadcrumbLazy('action.rejected', 'timesheet:one-day')
        // signed-out-ok: nothing is read again here; the signed-out note replaces the retry wording
        if (!dropped) setError(actionFailureText(e, "Couldn't load this day. Check your connection and try again."))
      }
    })()
    return () => { dropped = true }
  }, [half, date, attempt])

  const retry = useCallback(() => {
    setError(null)
    setAttempt((n) => n + 1)
  }, [])

  if (error) return <LoadFailedAlert what="this day" error={error} onRetry={retry} />
  if (!views) return <p role="status" className="text-sm text-muted-foreground">Loading the stores…</p>
  const byId = new Map(views.map((v) => [v.id, v]))
  const shown = stores.flatMap((store) => {
    const view = byId.get(store.id)
    return view ? [{ store, view }] : []
  })
  if (!shown.length) return <p className="text-sm text-muted-foreground">No store to show for this day.</p>
  return (
    <div className="space-y-4">
      {shown.map(({ store, view }) => <StoreOnDay key={store.id} view={view} storeName={store.name} onPick={setPicked} />)}
      {picked && (
        <DayPanel
          key={`${picked.view.id}:${picked.guardId}`}
          {...picked}
          date={date}
          phone={phone}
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
