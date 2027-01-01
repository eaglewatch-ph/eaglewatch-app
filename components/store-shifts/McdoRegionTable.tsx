'use client'
// McDonald's "By region": one row per region and one for all regions (rows from buildMcdoRegionRows). A row opens into
// shift lengths, areas and two labelled lines; a shift-length count and an area name open those stores on Territories.
// Scheduled and unfilled figures are today's stores; authorized figures and relievers follow the "as of" date.
import { Fragment, useState, type ReactNode } from 'react'
import Link from 'next/link'
import { ChevronDown, ChevronRight, Layers } from 'lucide-react'
import { MCDO_TERRITORY_CLIENT } from '@/lib/sa-territories/clients'
import { territoriesHref } from '@/lib/sa-territories/dashboard-links'
import type { FacetFilter } from '@/lib/sa-territories/types'
import { idofPostsOnLabel } from '@/lib/store-shifts/auth-labels'
import { deltaText, deltaTone } from '@/lib/store-shifts/delta-cell'
import type { McdoRegionRow } from '@/lib/store-shifts/region-overview'
import { TAP_MD } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'
import { DRILL_LINK } from './DashboardSections'
import { SectionCard } from './SectionCard'

const NUM = 'px-3 py-2 text-right tabular-nums'
const FIRST = 'sticky left-0 z-10 bg-card px-3 py-2 text-left'
const HEAD = 'px-3 py-2 text-right align-bottom font-semibold'
const n = (v: number | null) => (v === null ? '—' : v.toLocaleString('en-PH'))
const fmt1 = (v: number) => (Number.isInteger(v) ? String(v) : v.toFixed(2).replace(/0$/, ''))

const regionFilter = (key: string): FacetFilter =>
  key === 'NCR' || key === 'Region 3' ? { kind: 'value', value: key } : { kind: 'all' }
const areaFilter = (area: string): FacetFilter => (area === 'Unspecified' ? { kind: 'none' } : { kind: 'value', value: area })

export default function McdoRegionTable({ rows, asOf, isToday, period, controls, children }: {
  rows: McdoRegionRow[]
  asOf: string
  isToday: boolean
  /** The trend range, carried to Territories for its Manhour Deviation links. */
  period: { from: string; to: string }
  /** The "authorized as of" date control. */
  controls: ReactNode
  children?: ReactNode
}) {
  const [open, setOpen] = useState<ReadonlySet<string>>(() => new Set())
  const toggle = (key: string) =>
    setOpen((prev) => {
      const next = new Set(prev)
      if (next.has(key)) next.delete(key)
      else next.add(key)
      return next
    })
  const sched = (label: string) => (isToday ? label : `${label} (today)`)
  const posts = (scheduled: number, authorized: number) => (
    <td className={cn(NUM, scheduled !== authorized && 'font-bold', scheduled !== authorized && isToday && 'text-danger-fg')}>
      {authorized}
      {scheduled !== authorized && <span className="sr-only"> (does not match scheduled)</span>}
    </td>
  )
  const diff = (delta: number | null) =>
    delta === null ? (
      <td className={NUM}>—</td>
    ) : (
      <td className={cn(NUM, deltaTone(delta, isToday), Math.round(delta) !== 0 && 'font-bold')}>
        {deltaText(delta)}
        {Math.round(delta) !== 0 && <span className="sr-only"> (does not match)</span>}
      </td>
    )
  const count = (value: number, region: string, shift: 'day' | 'night', hours: number) =>
    value === 0 ? (
      0
    ) : (
      <Link
        href={territoriesHref(MCDO_TERRITORY_CLIENT, { region: regionFilter(region), shift, hours }, period)}
        aria-label={`${value} ${shift} posts of ${hours} hours${region === 'Combined' ? '' : ` in ${region}`}: open on Territories`}
        className={DRILL_LINK}
      >
        {value}
      </Link>
    )
  const dash = <td className={NUM}>—</td>

  return (
    <SectionCard
      icon={Layers}
      title="By region"
      hint={`Scheduled posts are counted from each store's duty window; scheduled and unfilled figures are today's. Authorized posts, authorized man-hours and relievers follow the IDOF date below. Links open today's stores. Bold = scheduled and authorized do not match.`}
    >
      <div className="px-4 pt-3">{controls}</div>
      <div className="relative mt-3 overflow-x-auto print:overflow-visible">
        <table className="min-w-full text-sm print:text-xs print:[&_td]:px-1 print:[&_th]:px-1">
          <thead>
            <tr className="border-b">
              <th scope="col" rowSpan={2} className={cn(FIRST, 'align-bottom font-semibold')}>Region</th>
              <th scope="colgroup" colSpan={2} className="border-b px-3 py-1 text-center font-semibold">Day posts</th>
              <th scope="colgroup" colSpan={2} className="border-b px-3 py-1 text-center font-semibold">Night posts</th>
              <th scope="colgroup" colSpan={4} className="border-b px-3 py-1 text-center font-semibold">Man-hours</th>
              <th scope="col" rowSpan={2} className={HEAD}>Relievers</th>
              <th scope="col" rowSpan={2} className={HEAD}>Unfilled posts (roster)</th>
            </tr>
            <tr className="border-b">
              <th scope="col" className={HEAD}>{sched('Scheduled')}</th>
              <th scope="col" className={HEAD}>Authorized</th>
              <th scope="col" className={HEAD}>{sched('Scheduled')}</th>
              <th scope="col" className={HEAD}>Authorized</th>
              <th scope="col" className={HEAD}>{sched('Scheduled a day')}</th>
              <th scope="col" className={HEAD}>Authorized a day</th>
              <th scope="col" className={HEAD}>Difference</th>
              <th scope="col" className={HEAD}>{sched('Scheduled a week')}</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((r) => {
              const isOpen = open.has(r.key)
              const { shiftLengths, areas, postsOnAsOf, relievers } = r.details
              return (
                <Fragment key={r.key}>
                  <tr className={cn('border-b', r.kind === 'combined' && 'font-semibold')}>
                    <th scope="row" className={FIRST}>
                      <button type="button" aria-expanded={isOpen} onClick={() => toggle(r.key)} className={cn(TAP_MD, 'inline-flex items-center gap-1 text-left font-semibold')}>
                        {isOpen ? <ChevronDown className="size-4 shrink-0" aria-hidden="true" /> : <ChevronRight className="size-4 shrink-0" aria-hidden="true" />}
                        {r.label}
                      </button>
                    </th>
                    <td className={NUM}>{r.dayScheduled}</td>
                    {posts(r.dayScheduled, r.dayAuthorized)}
                    <td className={NUM}>{r.nightScheduled}</td>
                    {posts(r.nightScheduled, r.nightAuthorized)}
                    <td className={NUM}>{n(r.manHoursScheduled)}</td>
                    <td className={NUM}>{n(Math.round(r.manHoursAuthorized))}</td>
                    {diff(r.manHoursDelta)}
                    <td className={NUM}>{n(r.manHoursWeek)}</td>
                    <td className={NUM}>{fmt1(r.relievers)}</td>
                    <td className={NUM}>{r.unfilled}</td>
                  </tr>
                  {isOpen && shiftLengths.map((s) => (
                    <tr key={s.hours} className="border-b">
                      <th scope="row" className={cn(FIRST, 'pl-8 font-normal')}>{s.hours}-hour shifts</th>
                      <td className={NUM}>{count(s.day, r.key, 'day', s.hours)}</td>
                      {dash}
                      <td className={NUM}>{count(s.night, r.key, 'night', s.hours)}</td>
                      {dash}
                      <td className={NUM}>{n(s.manHoursScheduled)}</td>
                      {dash}{dash}
                      <td className={NUM}>{n(s.manHoursScheduled === null ? null : s.manHoursScheduled * 7)}</td>
                      {dash}{dash}
                    </tr>
                  ))}
                  {isOpen && areas.map((a) => (
                    <tr key={a.area} className="border-b">
                      <th scope="row" className={cn(FIRST, 'pl-8 font-normal')}>
                        {a.hasStore ? (
                          <Link href={territoriesHref(MCDO_TERRITORY_CLIENT, { region: areaFilter(a.area) }, period)} className={DRILL_LINK}>
                            {a.area}
                          </Link>
                        ) : (
                          // Territories reads an area none of today's stores has as "All".
                          a.area
                        )}
                      </th>
                      <td className={NUM}>{n(a.dayPosts)}</td>
                      {dash}
                      <td className={NUM}>{n(a.nightPosts)}</td>
                      {dash}
                      <td className={NUM}>{n(a.manHoursScheduled)}</td>
                      <td className={NUM}>{n(a.manHoursAuthorized === null ? null : Math.round(a.manHoursAuthorized))}</td>
                      {diff(a.manHoursDelta)}
                      <td className={NUM}>{n(a.manHoursWeek)}</td>
                      {dash}{dash}
                    </tr>
                  ))}
                  {isOpen && (
                    <tr className="border-b">
                      <td colSpan={11} className="px-3 py-2 text-xs text-muted-foreground">
                        <div className="sticky left-3 w-fit max-w-[75vw]">
                          <p>{`${idofPostsOnLabel(asOf)}: Day ${postsOnAsOf.day} · Night ${postsOnAsOf.night} · Total ${postsOnAsOf.total}`}</p>
                          <p>{`Relievers: Day ${fmt1(relievers.day)} · Night ${fmt1(relievers.night)}`}</p>
                        </div>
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
