'use client'

// The guard box's UIR tab: one month of the guard's incident reports, counted at any store. Loads when opened.
import { useEffect, useState } from 'react'
import Link from 'next/link'
import { ChevronLeft, ChevronRight, TriangleAlert } from 'lucide-react'
import { loadGuardUirMonth } from '@/lib/dmc/guard-uir-month-action'
import MissedDaysMonthGrid, { type DayMark, type MissedDayCell } from '@/components/uir/MissedDaysMonthGrid'
import { Button } from '@/components/ui/button'
import { LoadFailedAlert } from '@/components/ui/load-failed-alert'
import { PhtDate } from '@/components/datetime/PhtDate'
import { addDaysPHT, addMonthsPHT } from '@/lib/datetime/pht'
import { dayMonthYmd } from '@/lib/datetime/day-month-pht'
import { formatMonthLabel } from '@/lib/dashboard/health/helpers'
import { useToday } from '@/lib/datetime/today-context'
import { addBreadcrumbLazy } from '@/lib/monitoring/sentry-lazy'
import { isNextRedirect } from '@/lib/offline/queue-handlers'
import { actionFailureText } from '@/lib/ui/failure-text'
import { TAP_ICON_MD, TAP_MD } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'
import type { GuardUirDay, GuardUirMonth, UirMark } from '@/app/dashboard/reports/securityassistant/_shared/soundoff-board-types'

type Loaded = { key: string; data: GuardUirMonth | null; error: string | null }

const LOAD_FAILED = "Couldn't load the UIR month. Check your connection and try again."
const LINK_CLASS = cn(TAP_MD, 'inline-flex items-center text-link underline')

const reports = (n: number) => `${n} UIR${n === 1 ? '' : 's'}`
const days = (n: number, what: string) => `${n} ${what}${n === 1 ? '' : 's'}`

/** Grid input. Only a day that owed reports and fell short is drawn red; a day with no count stays blank, never "0". */
function calendar(rows: GuardUirDay[], today: string) {
  const cells = new Map<string, MissedDayCell>()
  const marks = new Map<string, DayMark>()
  for (const d of rows) {
    const label = dayMonthYmd(d.date) ?? d.date
    if (d.kind === 'off') marks.set(d.date, { text: 'Off', label: `${label}: day off, no UIR needed`, tone: 'off' })
    // The read covers the whole month: a day still to come stays blank.
    else if (d.kind === 'none') { if (d.date <= today) marks.set(d.date, { text: '–', label: `${label}: nothing on record at your stores`, tone: 'plain' }) }
    else if (d.count === null) continue
    else if (d.count >= 2 || (d.short && d.owed === true)) {
      cells.set(d.date, { report_date: d.date, duty_guards: 1, zero_guards: d.count === 0 ? 1 : 0, one_guards: d.count === 1 ? 1 : 0 })
    } else marks.set(d.date, { text: String(d.count), label: `${label}: ${reports(d.count)}${d.owed === false ? ', not required' : ''}`, tone: 'plain' })
  }
  return { cells, marks }
}

function summary(rows: GuardUirDay[]): string[] {
  const duty = rows.filter((d) => d.kind === 'duty')
  const short = duty.filter((d) => d.short && d.owed === true)
  const none = short.filter((d) => d.count === 0).length
  const off = rows.filter((d) => d.kind === 'off').length
  const unchecked = duty.filter((d) => d.count === null || d.owed === null).length
  const lines: string[] = []
  // A client that owes no reports gets counts only.
  if (duty.some((d) => d.owed === true)) lines.push(`${days(short.length, 'short day')}: ${none} with none, ${short.length - none} with one`)
  if (off > 0) lines.push(`${days(off, 'day')} off, no UIR needed`)
  // No count: still open, or not counted. Said so, never shown as none filed.
  if (unchecked > 0) lines.push(`${days(unchecked, 'duty day')} with no count`)
  return lines
}

export default function GuardUirTab({ guardId, storeId, date, uir, client, shiftLabel, phone, boardShort }: {
  guardId: string
  storeId: string
  /** The duty's UIR date: the month it opens on. */
  date: string
  uir: UirMark | null
  client: 'mcdonalds' | 'planet-sports'
  shiftLabel: string
  phone: string | null
  /** The board's verdict on `date`: short, its duty over. */
  boardShort?: boolean
}) {
  const today = useToday()
  const thisMonth = today.slice(0, 7)
  const [month, setMonth] = useState(date.slice(0, 7))
  const [attempt, setAttempt] = useState(0)
  const [loaded, setLoaded] = useState<Loaded | null>(null)
  const key = `${guardId}|${storeId}|${month}|${attempt}`
  // Only the answer for what is on screen: a slower answer for an earlier month is never shown.
  const current = loaded?.key === key ? loaded : null

  useEffect(() => {
    let cancelled = false
    ;(async () => {
      try {
        const res = await loadGuardUirMonth({ guardId, storeId, date, month })
        if (cancelled) return
        setLoaded('error' in res ? { key, data: null, error: res.error } : { key, data: res.data, error: null })
      } catch (e) {
        if (cancelled || isNextRedirect(e)) return
        addBreadcrumbLazy('action.rejected', 'guard-box:uir-month')
        setLoaded({ key, data: null, error: actionFailureText(e, LOAD_FAILED) })
      }
    })()
    return () => { cancelled = true }
  }, [guardId, storeId, date, month, key])

  const data = current?.data ?? null
  // The board takes a duty as over two hours after its scheduled end; the month read only has the sound-offs and waits longer. On the opened date the board's verdict stands.
  const monthDays = data?.days.map((d) => (boardShort && uir && d.date === date && d.owed === true && d.count !== null && d.count < uir.needed ? { ...d, short: true } : d)) ?? []
  const dutyDay = monthDays.find((d) => d.date === date)
  const from = `${month}-01`
  const to = addDaysPHT(addMonthsPHT(from, 1), -1)
  const grid = data ? calendar(monthDays, today) : null

  return (
    <div className="space-y-3 px-4 py-4 text-sm text-foreground">
      <div>
        <p className="font-medium">{shiftLabel}</p>
        {uir && (
          <p className="text-muted-foreground">
            <PhtDate ymd={uir.date} />: {uir.count === null ? 'UIR count could not be checked'
              : uir.owed === true ? `${uir.count} of ${uir.needed}, any store` : `${reports(uir.count)}, any store`}
          </p>
        )}
      </div>

      {uir && dutyDay?.short && dutyDay.owed === true && dutyDay.count !== null && (
        <div className="flex gap-2 rounded-lg bg-warning-bg px-3 py-2 text-warning-fg">
          <TriangleAlert className="mt-0.5 size-4 shrink-0" aria-hidden="true" />
          <p>
            <span className="font-semibold">{dutyDay.count === 0 ? 'No UIR' : reports(dutyDay.count)} for <PhtDate ymd={date} />.</span>{' '}
            Each guard files {uir.needed} for each duty day.
          </p>
        </div>
      )}

      <div className="flex items-center justify-between gap-2">
        <Button type="button" variant="outline" size="icon" className={TAP_ICON_MD} aria-label="Previous month"
          onClick={() => setMonth(addMonthsPHT(from, -1).slice(0, 7))}>
          <ChevronLeft aria-hidden="true" />
        </Button>
        <p className="font-semibold" aria-live="polite">{formatMonthLabel(month)}</p>
        <Button type="button" variant="outline" size="icon" className={TAP_ICON_MD} aria-label="Next month" disabled={month >= thisMonth}
          onClick={() => setMonth(addMonthsPHT(from, 1).slice(0, 7))}>
          <ChevronRight aria-hidden="true" />
        </Button>
      </div>

      {!current && <p role="status" aria-busy="true" className="text-muted-foreground">Loading UIR days…</p>}
      {current?.error && <LoadFailedAlert what="the UIR month" error={current.error} onRetry={() => setAttempt((n) => n + 1)} />}
      {data && grid && (
        <>
          {summary(monthDays).map((line) => <p key={line} className="text-muted-foreground">{line}</p>)}
          {/* The shared grid writes its day numbers smaller than this box allows. */}
          <div className="[&_span]:text-xs">
            <MissedDaysMonthGrid from={from} to={to} lastCountable={to} days={grid.cells} marks={grid.marks} mode="guard" />
          </div>
          <p className="text-xs text-muted-foreground">
            Counted at any store. ✓ two or more, 1 one, 0 none. Off: day off, no UIR needed. – nothing on record at your stores. A blank day has no count.
          </p>
          <div>
            {data.lastUir ? (
              <>
                <span className="font-semibold">Last UIR you can open:</span> <PhtDate ymd={data.lastUir.date} />
                {data.lastUir.storeName && `, ${data.lastUir.storeName}`}{' '}
                <Link href={`/dashboard/reports/securityassistant/uir/${data.lastUir.id}`} className={LINK_CLASS}>open it</Link>
              </>
            ) : <span className="text-muted-foreground">No UIR you can open yet.</span>}
          </div>
        </>
      )}

      <div className="flex flex-wrap gap-2 border-t pt-3">
        {phone && (
          <Button asChild className={TAP_MD}>
            <a href={`tel:${phone}`} className={TAP_MD}>Call</a>
          </Button>
        )}
        <Button asChild variant="outline" className={TAP_MD}>
          <Link href={`/dashboard/reports/securityassistant/uir/guards/${guardId}/history?section=${client}&month=${month}`} className={TAP_MD}>Full history</Link>
        </Button>
      </div>
    </div>
  )
}
