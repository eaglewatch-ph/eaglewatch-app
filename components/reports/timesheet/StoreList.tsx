'use client'

// The stores of one group. Stores that need work are first and open; the rest are one line. Opening a store reads it.
import { useCallback, useEffect, useState } from 'react'
import { ChevronDown } from 'lucide-react'
import { openStore } from '@/app/dashboard/reports/securityassistant/mcdonalds/daily-time-record/actions'
import { PhtDate } from '@/components/datetime/PhtDate'
import { Button } from '@/components/ui/button'
import { LoadFailedAlert } from '@/components/ui/load-failed-alert'
import { StatusChip, type StatusTone } from '@/components/ui/status-chip'
import { addDaysPHT, formatShortDatePHT } from '@/lib/datetime/pht'
import { addBreadcrumbLazy } from '@/lib/monitoring/sentry-lazy'
import { STATUS_LABELS, TYPE_LABELS, type ListStore, type StoreSummary } from '@/lib/timesheet/filters'
import type { StoreView } from '@/lib/timesheet/view'
import { useIsMobile } from '@/lib/use-is-mobile'
import { actionFailureText } from '@/lib/ui/failure-text'
import { TAP_MD } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'
import CheckStore from './CheckStore'
import CompareSwitch from './CompareSwitch'
import CopyBox from './CopyBox'
import DayPanel from './DayPanel'
import DmcDifferences from './DmcDifferences'
import type { Paint } from './press'
import SetByHand from './SetByHand'
import StoreGrid from './StoreGrid'
import StorePhone from './StorePhone'
import ToSettle from './ToSettle'

export type StoreListProps = {
  half: string
  openId: string | null
  onOpen: (id: string | null) => void
  /** By store id, the guards whose own line waits for somebody else. */
  ownLines?: Record<string, string[]>
  /** By store id: counts up when a press outside the store changed it, and an opened store is read again. */
  stale?: Record<string, number>
}

const TONES: Record<StoreSummary['status'], StatusTone> = {
  to_settle: 'warning', look_again: 'danger', ready: 'info', checked: 'success', up_to_date: 'neutral',
}
const WORK = new Set<StoreSummary['status']>(['to_settle', 'look_again', 'ready'])
const needsWork = (store: ListStore) => !!store.summary && WORK.has(store.summary.status)

/** "Dec 3 to Dec 5, Dec 9". */
function dateRanges(dates: string[]): string {
  const ranges: [string, string][] = []
  for (const date of dates) {
    const last = ranges.at(-1)
    if (last && addDaysPHT(last[1], 1) === date) last[1] = date
    else ranges.push([date, date])
  }
  return ranges
    .map(([from, to]) => (from === to ? formatShortDatePHT(from) : `${formatShortDatePHT(from)} to ${formatShortDatePHT(to)}`))
    .join(', ')
}

const count = (n: number, one: string, many: string) => (n ? `${n} ${n === 1 ? one : many}` : null)

function facts({ counts, counted, ordered }: StoreSummary): string {
  return [
    ordered === null ? `${counted} hours counted, order not known` : `${counted} of ${ordered} hours counted`,
    count(counts.missing, 'day with nothing on record', 'days with nothing on record'),
    count(counts.decide, 'day to decide', 'days to decide'),
    count(counts.silentGuards, 'guard with no sound-off', 'guards with no sound-off'),
    count(counts.waiting, 'waiting for an answer', 'waiting for an answer'),
    count(counts.handDays, 'day set by hand', 'days set by hand'),
  ]
    .filter(Boolean)
    .join(' · ')
}

type Picked = { guardId: string; date: string; anchor: HTMLElement }

/** An opened store: the grid (the phone's list on a phone), what is still open, and the opened day. */
function StoreDays({ id, half, name, ownLines, version }: { id: string; half: string; name: string; ownLines?: string[]; version?: number }) {
  const [view, setView] = useState<StoreView | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [attempt, setAttempt] = useState(0)
  const [picked, setPicked] = useState<Picked | null>(null)
  const phone = useIsMobile()

  useEffect(() => {
    let dropped = false
    void (async () => {
      try {
        const result = await openStore(id, half)
        if (dropped) return
        if ('error' in result) setError(result.error)
        else setView(result.data)
      } catch (e) {
        addBreadcrumbLazy('action.rejected', 'timesheet:open-store')
        // signed-out-ok: nothing is read again here; the signed-out note replaces the retry wording
        if (!dropped) setError(actionFailureText(e, "Couldn't load this store. Check your connection and try again."))
      }
    })()
    return () => { dropped = true }
  }, [id, half, attempt, version])

  const retry = useCallback(() => {
    setError(null)
    setAttempt((n) => n + 1)
  }, [])

  /** From the action's own answer; with no store in it, read again. */
  const paint: Paint = (store) => (store ? setView(store) : retry())

  if (error) return <LoadFailedAlert what="this store" error={error} onRetry={retry} />
  if (!view) return <p role="status" className="text-sm text-muted-foreground">Loading the guards…</p>
  const noGuard = !view.lines.length && <p className="text-sm text-muted-foreground">No guard on this store in this half month.</p>
  // A covering SA has no shifts to show. Anybody else still sees the order and what is open.
  if (noGuard && view.level === 'cover') return noGuard
  const onOpen = (guardId: string, date: string, anchor: HTMLElement) => setPicked({ guardId, date, anchor })
  // The days still to settle, in To settle's order; Next goes round them.
  const open = view.level === 'cover' ? [] : view.items.flatMap((i) => (i.guardId && i.date ? [{ guardId: i.guardId, date: i.date }] : []))
  const at = open.findIndex((i) => i.guardId === picked?.guardId && i.date === picked.date)
  const next = picked ? open[(at + 1) % (open.length || 1)] : undefined
  const onNext = next && (next.guardId !== picked?.guardId || next.date !== picked.date)
    ? () => {
        const label = `${view.names[next.guardId] ?? 'Name not on file'}, ${formatShortDatePHT(next.date)}:`
        const cell = [...document.querySelectorAll<HTMLElement>('button[aria-label]')].find((b) => b.getAttribute('aria-label')!.startsWith(label))
        setPicked({ ...next, anchor: cell ?? picked!.anchor })
      }
    : undefined
  return (
    <div className="space-y-3">
      {view.level === 'cover' && view.period?.status === 'checked' && view.period.at && (
        <p className="text-xs text-muted-foreground">Checked <PhtDate instant={view.period.at} month="short" /></p>
      )}
      {view.level !== 'cover' && <CheckStore view={view} onStore={paint} />}
      {view.level !== 'cover' && <CopyBox view={view} onStore={paint} />}
      {view.level !== 'cover' && <CompareSwitch view={view} onStore={paint} onCompare={(compare) => setView({ ...view, compare })} />}
      {noGuard}
      {phone ? <StorePhone view={view} onOpen={onOpen} /> : <StoreGrid view={view} storeName={name} onOpen={onOpen} />}
      {view.level !== 'cover' && <ToSettle view={view} onStore={paint} ownLines={ownLines} />}
      {view.level !== 'cover' && <DmcDifferences view={view} />}
      {view.level !== 'cover' && <SetByHand view={view} />}
      {picked && (
        <DayPanel
          key={`${picked.guardId}:${picked.date}`}
          view={view}
          storeName={name}
          {...picked}
          phone={phone}
          onClose={() => setPicked(null)}
          onStore={paint}
          onNext={onNext}
        />
      )}
    </div>
  )
}

function StoreRowCard({ store, half, openId, onOpen, ownLines, stale }: StoreListProps & { store: ListStore }) {
  const { summary } = store
  const open = openId === store.id
  const work = needsWork(store)
  return (
    <li className={cn('space-y-2 rounded-lg border bg-card', work ? 'p-4' : 'px-4 py-2')}>
      <div className="flex flex-wrap items-center gap-2">
        {/* Its own line on a phone: beside the chip and the button a name broke letter by letter. */}
        <h3 className="w-full min-w-0 break-words text-base font-semibold sm:w-auto sm:flex-1">{store.name}</h3>
        {summary && (
          <StatusChip tone={TONES[summary.status]} icon="attention">{STATUS_LABELS[summary.status]}</StatusChip>
        )}
        <Button type="button" variant="outline" className={TAP_MD} aria-expanded={open} onClick={() => onOpen(open ? null : store.id)}>
          {open ? 'Hide guards' : 'Show guards'}
          <ChevronDown aria-hidden="true" className={cn('transition-transform', open && 'rotate-180')} />
        </Button>
      </div>
      {store.coverDates && <p className="text-sm text-muted-foreground">Covering {dateRanges(store.coverDates)}, read only.</p>}
      {store.compare && <p className="text-sm text-muted-foreground">Typed by hand to compare</p>}
      {summary && work && (
        <>
          <p className="break-words text-sm">{facts(summary)}</p>
          <p className="break-words text-xs text-muted-foreground">
            {[store.area, TYPE_LABELS[store.type], store.storeGroupLabel, store.also.length ? `Also ${store.also.join(', ')}` : null]
              .filter(Boolean)
              .join(' · ')}
          </p>
        </>
      )}
      {summary?.checkedAt && (
        <p className="text-xs text-muted-foreground">
          Checked <PhtDate instant={summary.checkedAt} month="short" />
          {/* A store that needs work says it in its line above. */}
          {!work && summary.counts.handDays > 0 && ` · ${count(summary.counts.handDays, 'day set by hand', 'days set by hand')}`}
        </p>
      )}
      {open && <StoreDays key={`${half}:${store.id}`} id={store.id} half={half} name={store.name} ownLines={ownLines?.[store.id]} version={stale?.[store.id]} />}
    </li>
  )
}

export default function StoreList({ stores, ...rest }: StoreListProps & { stores: ListStore[] }) {
  const ordered = [...stores].sort((a, b) => Number(needsWork(b)) - Number(needsWork(a)) || a.name.localeCompare(b.name))
  return (
    <ul className="space-y-2">
      {ordered.map((store) => <StoreRowCard key={store.id} store={store} {...rest} />)}
    </ul>
  )
}
