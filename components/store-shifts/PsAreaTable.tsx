'use client'
// Planet Sports "By area": man-hours, relievers and unfilled posts per area (rows from buildPsAreaRows). An area with
// stores that have a saved duty window opens into them. Scheduled and unfilled figures are today's stores; authorized
// figures and relievers follow the "as of" date.
import { Fragment, useState, type ReactNode } from 'react'
import { ChevronDown, ChevronRight, Clock } from 'lucide-react'
import { AUTH_LABELS } from '@/lib/store-shifts/auth-labels'
import { deltaText, deltaTone } from '@/lib/store-shifts/delta-cell'
import type { PsAreaRow } from '@/lib/store-shifts/region-overview'
import { TAP_MD } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'
import { SectionCard } from './SectionCard'

const NUM = 'px-3 py-2 text-right tabular-nums'
const FIRST = 'sticky left-0 z-10 bg-card px-3 py-2 text-left'
const HEAD = 'px-3 py-2 text-right align-bottom font-semibold'
const fmt1 = (v: number) => (Number.isInteger(v) ? String(v) : v.toFixed(2).replace(/\.?0+$/, ''))

export default function PsAreaTable({ rows, isToday, asOfText, children }: {
  rows: PsAreaRow[]
  isToday: boolean
  /** "as of Sep 1, 2026" / "as of today (…)". */
  asOfText: string
  children?: ReactNode
}) {
  const [open, setOpen] = useState<ReadonlySet<string>>(() => new Set())
  const toggle = (area: string) =>
    setOpen((prev) => {
      const next = new Set(prev)
      if (next.has(area)) next.delete(area)
      else next.add(area)
      return next
    })
  const sched = (label: string) => (isToday ? label : `${label} (today)`)
  const windowedCount = rows.reduce((n, r) => n + r.windowedStores.length, 0)
  return (
    <SectionCard
      icon={Clock}
      title="By area"
      hint={`Scheduled and unfilled figures are today's; authorized man-hours and relievers are ${asOfText}.${windowedCount > 0 ? ` ${windowedCount} site${windowedCount === 1 ? '' : 's'} with an explicit duty window: open an area to see them.` : ''}`}
    >
      <div className="relative overflow-x-auto print:overflow-visible">
        <table className="min-w-full text-sm print:text-xs print:[&_td]:px-1 print:[&_th]:px-1">
          <thead>
            <tr className="border-b">
              <th scope="col" rowSpan={2} className={cn(FIRST, 'align-bottom font-semibold')}>Area</th>
              <th scope="colgroup" colSpan={3} className="border-b px-3 py-1 text-center font-semibold">Man-hours</th>
              <th scope="col" rowSpan={2} className={HEAD}>Relievers</th>
              <th scope="col" rowSpan={2} className={HEAD}>Unfilled posts (roster)</th>
            </tr>
            <tr className="border-b">
              <th scope="col" className={HEAD}>{sched('Scheduled a day')}</th>
              <th scope="col" className={HEAD}>Authorized a day</th>
              <th scope="col" className={HEAD}>Difference</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((r) => {
              const isOpen = open.has(r.area)
              return (
                <Fragment key={r.area}>
                  <tr className={cn('border-b', r.kind === 'combined' && 'font-semibold')}>
                    <th scope="row" className={cn(FIRST, 'font-semibold')}>
                      {r.windowedStores.length > 0 ? (
                        <button type="button" aria-expanded={isOpen} onClick={() => toggle(r.area)} className={cn(TAP_MD, 'inline-flex items-center gap-1 text-left font-semibold')}>
                          {isOpen ? <ChevronDown className="size-4 shrink-0" aria-hidden="true" /> : <ChevronRight className="size-4 shrink-0" aria-hidden="true" />}
                          {r.label}
                        </button>
                      ) : (
                        r.label
                      )}
                    </th>
                    <td className={NUM}>{r.manHoursScheduled.toLocaleString('en-PH')}</td>
                    <td className={NUM}>{Math.round(r.manHoursAuthorized).toLocaleString('en-PH')}</td>
                    <td className={cn(NUM, deltaTone(r.manHoursDelta, isToday), r.manHoursDelta !== 0 && 'font-bold')}>
                      {deltaText(r.manHoursDelta)}
                      {r.manHoursDelta !== 0 && <span className="sr-only"> (does not match)</span>}
                    </td>
                    <td className={NUM}>{fmt1(r.relievers)}</td>
                    <td className={NUM}>{r.unfilled}</td>
                  </tr>
                  {isOpen && (
                    <tr className="border-b">
                      <td colSpan={6} className="px-3 py-2">
                        <table className="w-full text-sm">
                          <thead>
                            <tr className="border-b text-left text-muted-foreground">
                              <th scope="col" className="py-1.5 pr-3 font-medium">Store</th>
                              <th scope="col" className="py-1.5 pr-3 font-medium">Window</th>
                              <th scope="col" className="py-1.5 pr-3 text-right font-medium">{sched('Window hrs')}</th>
                              <th scope="col" className="py-1.5 text-right font-medium" title={AUTH_LABELS.headcountTip}>{AUTH_LABELS.authorizedHeadcount}</th>
                            </tr>
                          </thead>
                          <tbody>
                            {r.windowedStores.map((s) => (
                              <tr key={s.id} className="border-b last:border-0">
                                <td className="py-1.5 pr-3 font-medium">{s.name}</td>
                                <td className="py-1.5 pr-3 tabular-nums">{s.window ?? '—'}</td>
                                <td className="py-1.5 pr-3 text-right tabular-nums">{s.windowHours ?? '—'}</td>
                                <td className={cn('py-1.5 text-right tabular-nums', s.drift && 'font-bold text-danger-fg')}>
                                  {s.authorized}
                                  {s.drift && <span className="sr-only"> (hours differ from IDOF)</span>}
                                </td>
                              </tr>
                            ))}
                          </tbody>
                        </table>
                        <p className="mt-2 text-xs text-muted-foreground">IDOF-basis stores have no explicit schedule to reconcile and are omitted here.</p>
                      </td>
                    </tr>
                  )}
                </Fragment>
              )
            })}
          </tbody>
        </table>
      </div>
      {children}
    </SectionCard>
  )
}
