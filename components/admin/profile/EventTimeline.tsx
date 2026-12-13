// components/admin/profile/EventTimeline.tsx
//
// Horizontal event-marker strip — pure CSS, no chart library. One row
// spanning Jan 1 → Dec 31 of `year`, with month gridlines and a colored
// dot per event positioned by left:%. Label comes from MOVEMENT_LABEL; the
// dot colour comes from the shared status-pill palette.

import { MOVEMENT_LABEL } from '@/lib/movements/labels'
import { employeeStatusDotClass } from '@/lib/employee-status-tone'

export type TimelineEvent = {
  iso: string                      // YYYY-MM-DD
  kind: string                     // movement_type key
  href?: string
}

type Props = {
  year: number
  events: TimelineEvent[]
}

function isLeap(year: number): boolean {
  return (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0
}

function dayOfYearPct(iso: string, year: number): number {
  const start = Date.UTC(year, 0, 1)
  const t = new Date(iso + 'T12:00:00Z').getTime()
  const days = Math.floor((t - start) / 86400000)
  const total = isLeap(year) ? 366 : 365
  return Math.max(0, Math.min(100, (days / total) * 100))
}

const MONTHS = ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec']

// The dot's solid fill = the solid fill of the badge tone for this movement.
function dotBg(kind: string): string {
  return employeeStatusDotClass(kind)
}

export default function EventTimeline({ year, events }: Props) {
  return (
    <div className="rounded-lg border border-gray-200 bg-white p-4">
      <div className="relative h-12">
        {MONTHS.map((m, i) => (
          <div
            key={m}
            className="absolute top-0 bottom-0 border-l border-gray-100 text-[10px] text-gray-400 pl-1"
            style={{ left: `${(i / 12) * 100}%` }}
          >{m}</div>
        ))}
        <div className="absolute left-0 right-0 top-1/2 h-px bg-gray-200" />
        {events.map((e, i) => (
          <a
            key={i}
            // tap-ok: one dot in a dense 12-month, day-of-year strip — adjacent
            // event dots can sit only a few px apart (two movements days apart
            // land only ~1-2px apart on a ~350px-wide phone strip), and every
            // neighbour is itself a target; a 44px box, or even the declined
            // floor TAP_ICON_MD, would overlap several neighbouring dots and
            // cause mis-taps rather than prevent them.
            href={e.href}
            title={`${MOVEMENT_LABEL[e.kind] ?? e.kind} · ${e.iso}`}
            className={`absolute -translate-x-1/2 -translate-y-1/2 top-1/2 inline-block w-3 h-3 rounded-full border border-white shadow-sm ${dotBg(e.kind)}`}
            style={{ left: `${dayOfYearPct(e.iso, year)}%` }}
          />
        ))}
      </div>
    </div>
  )
}
