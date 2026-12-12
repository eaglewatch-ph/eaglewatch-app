import { PhtTime } from '@/components/datetime/PhtTime'
import { formatShortDatePHT } from '@/lib/datetime/pht'
import { phtDateOf } from '@/lib/sa-payroll/duty-ledger'
import { formatMins } from '@/lib/sa-payroll/format'
import type { DaySlice, DayVisit } from '@/lib/sa-payroll/day-fingerprint'
import type { DailyTotals } from '@/lib/sa-payroll/day-totals'
import { cn } from '@/lib/utils'
import { TAP_MD } from '@/lib/ui/tap-target'
import { recordHref } from './day-links'

// Presentational only. `null` for a prop means THAT section's source failed to load (shown as "Couldn't load ..."); an empty list means the
// source loaded and held nothing for the day ("No visits"), which is still a day the admin can tick.

/** idPrefix keeps the section ids unique when several days are rendered on one page (the detail page's "review the remaining days" list). */
/** headingLevel: the day page leaves it at 2; the detail page nests these under its own per-day h2 and passes 3. */
type Props = { slice: DaySlice | null; pay: DailyTotals | null; visits: DayVisit[] | null; idPrefix?: string; headingLevel?: 2 | 3 }
type Level = 2 | 3

const CARD = 'rounded-xl border border-gray-200 bg-white p-4'
const FAILED = 'text-sm text-amber-800'
const EMPTY = 'text-sm text-gray-500'

/** "travelPathSigned" -> "Travel path signed" */
function humanize(key: string): string {
  const s = key.replace(/([A-Z])/g, ' $1').toLowerCase()
  return s.charAt(0).toUpperCase() + s.slice(1)
}

function Section({ id, title, level, children }: { id: string; title: string; level: Level; children: React.ReactNode }) {
  const Heading = level === 3 ? 'h3' : 'h2'
  return (
    <section aria-labelledby={id} className={CARD}>
      <Heading id={id} className="mb-2 text-sm font-semibold text-gray-900">{title}</Heading>
      {children}
    </section>
  )
}

function Stat({ label, mins }: { label: string; mins: number }) {
  return (
    <div>
      <dt className="text-xs text-gray-500">{label}</dt>
      <dd className="text-sm font-medium text-gray-900">{formatMins(mins)}</dd>
    </div>
  )
}

function PaySection({ slice, pay, idPrefix, level }: { slice: DaySlice | null; pay: DailyTotals | null; idPrefix: string; level: Level }) {
  if (!slice || !pay) return <Section id={`${idPrefix}day-pay`} title="Pay that day" level={level}><p className={FAILED}>Couldn&apos;t load pay for this day</p></Section>
  return (
    <Section id={`${idPrefix}day-pay`} title="Pay that day" level={level}>
      <ul className="space-y-1 text-sm text-gray-800">
        {slice.duties.map((d) => (
          <li key={d.startAt}>
            Start <PhtTime value={d.startAt} /> → End <PhtTime value={d.endAt} /> · {formatMins(d.durationMins)}
          </li>
        ))}
        {slice.openDuties.map((o) => (
          <li key={`${o.kind}-${o.at}`} className="font-medium text-red-700">
            {o.kind === 'unpaired_start' ? 'Open duty (Start with no End) at ' : 'End with no Start at '}<PhtTime value={o.at} />
          </li>
        ))}
        {slice.dayOffs.length > 0 && <li>Day off</li>}
        {slice.coverUps.map((c) => (
          <li key={c.dtrEntryId}>Cover-up at {c.detachmentName} ({c.clientName}) {c.hours} h</li>
        ))}
      </ul>
      <dl className="mt-3 grid grid-cols-2 gap-3 sm:grid-cols-4">
        <Stat label="McDo" mins={pay.mcdo} />
        <Stat label="Operation" mins={pay.operation} />
        <Stat label="Admin" mins={pay.admin} />
        <Stat label="Worked" mins={pay.workedMins} />
      </dl>
    </Section>
  )
}

function Chip({ label, value }: { label: string; value: boolean | null }) {
  const mark = value === null ? '—' : value ? '✓' : '✗'
  const tone = value === null ? 'bg-gray-100 text-gray-600' : value ? 'bg-green-50 text-green-800' : 'bg-red-50 text-red-800'
  return <span className={`inline-flex rounded-full px-2 py-0.5 text-xs ${tone}`}>{mark} {label}</span>
}

function RecordLink({ v }: { v: DayVisit }) {
  return <a href={recordHref(v.source, v.id)} target="_blank" rel="noopener noreferrer" className={cn('inline-flex items-center text-sm font-medium text-blue-700 hover:underline', TAP_MD)}>Open record</a>
}

/** A PHT calendar day as "Nov 4" (noon-anchored helper), wrapped in <time> like PhtDate. */
function ShortDay({ iso }: { iso: string }) {
  const ymd = phtDateOf(iso)
  return <time dateTime={ymd}>{formatShortDatePHT(ymd)}</time>
}

/** Which time frame an SP card shows: the typed visit span (dated row) or the legacy submit-time rule. The end date appears only when it differs from the start. */
function SpSpanLine({ v }: { v: DayVisit }) {
  if (!v.typedSpan) return <p data-testid="inspection-span" className="text-xs text-gray-600">Logged by submit time</p>
  if (!v.arrivedAt || !v.departedAt) return null
  const overnight = phtDateOf(v.departedAt) !== phtDateOf(v.arrivedAt)
  return (
    <p data-testid="inspection-span" className="text-xs text-gray-600">
      Visit <PhtTime value={v.arrivedAt} /> <ShortDay iso={v.arrivedAt} /> → <PhtTime value={v.departedAt} />{overnight && <> <ShortDay iso={v.departedAt} /></>}
    </p>
  )
}

function InspectionCard({ v }: { v: DayVisit }) {
  const isSp = v.source.startsWith('sp_')
  const checks = Object.entries(v.checks)
  const ratings = Object.entries(v.ratings).filter(([, n]) => n !== null)
  return (
    <li className="rounded-lg border border-gray-200 p-3">
      <p className="text-sm font-medium text-gray-900">
        {v.storeName ?? 'Unknown store'}
        {!v.typedSpan && v.arrivedAt && <> · <PhtTime value={v.arrivedAt} />{v.departedAt && <>–<PhtTime value={v.departedAt} /></>}</>}
      </p>
      {isSp && <SpSpanLine v={v} />}
      <p className="text-xs text-gray-600">
        Travel {v.travelMins === null ? '—' : formatMins(v.travelMins)} · Spent {v.spentMins === null ? '—' : formatMins(v.spentMins)}
        {v.guardName && <> · {v.guardName}</>}
      </p>
      {checks.length > 0 && (
        <div className="mt-2 flex flex-wrap gap-1">{checks.map(([k, val]) => <Chip key={k} label={humanize(k)} value={val} />)}</div>
      )}
      {ratings.length > 0 && (
        <p className="mt-1 text-xs text-gray-700">{ratings.map(([k, n]) => `${humanize(k)} ${n}/5`).join(' · ')}</p>
      )}
      {v.findings && <p className="mt-2 whitespace-pre-wrap text-sm text-gray-800">{v.findings}</p>}
      <div className="mt-2"><RecordLink v={v} /></div>
    </li>
  )
}

function ActivityCard({ v }: { v: DayVisit }) {
  return (
    <li className="rounded-lg border border-gray-200 p-3">
      <p className="text-sm font-medium text-gray-900">
        {v.source === 'incident' ? 'Critical incident' : 'Other activity'}{v.label && <> · {v.label}</>}
        {v.storeName && <> · {v.storeName}</>}
        {v.arrivedAt && <> · <PhtTime value={v.arrivedAt} />{v.departedAt && <>–<PhtTime value={v.departedAt} /></>}</>}
      </p>
      {v.spentMins !== null && <p className="text-xs text-gray-600">Spent {formatMins(v.spentMins)}</p>}
      {v.findings && <p className="mt-2 whitespace-pre-wrap text-sm text-gray-800">{v.findings}</p>}
      <div className="mt-2"><RecordLink v={v} /></div>
    </li>
  )
}

export default function DaySections({ slice, pay, visits, idPrefix = '', headingLevel = 2 }: Props) {
  const inspections = visits?.filter((v) => v.source.startsWith('sp_') || v.source.startsWith('det_')) ?? []
  const activities = visits?.filter((v) => v.source === 'other_activity' || v.source === 'incident') ?? []
  const soundoffs = visits?.filter((v) => v.source === 'soundoff') ?? []
  return (
    <div className="space-y-4">
      <PaySection slice={slice} pay={pay} idPrefix={idPrefix} level={headingLevel} />
      <Section id={`${idPrefix}day-visits`} level={headingLevel} title="Visits">
        {visits === null ? <p className={FAILED}>Couldn&apos;t load visits for this day</p>
          : inspections.length === 0 ? <p className={EMPTY}>No visits</p>
            : <ul className="space-y-2">{inspections.map((v) => <InspectionCard key={`${v.source}-${v.id}`} v={v} />)}</ul>}
      </Section>
      <Section id={`${idPrefix}day-activities`} level={headingLevel} title="Other activities and critical incidents">
        {visits === null ? <p className={FAILED}>Couldn&apos;t load activities for this day</p>
          : activities.length === 0 ? <p className={EMPTY}>No other activities or critical incidents</p>
            : <ul className="space-y-2">{activities.map((v) => <ActivityCard key={`${v.source}-${v.id}`} v={v} />)}</ul>}
      </Section>
      <Section id={`${idPrefix}day-soundoffs`} level={headingLevel} title="Sound-offs">
        {visits === null ? <p className={FAILED}>Couldn&apos;t load sound-offs for this day</p>
          : soundoffs.length === 0 ? <p className={EMPTY}>No sound-offs</p>
            : (
              <ul className="space-y-1 text-sm text-gray-800">
                {soundoffs.map((v) => (
                  <li key={v.id} className="flex flex-wrap items-center gap-2">
                    {v.arrivedAt && <PhtTime value={v.arrivedAt} />}<span>{v.label}</span>
                    <RecordLink v={v} />
                  </li>
                ))}
              </ul>
            )}
      </Section>
    </div>
  )
}
