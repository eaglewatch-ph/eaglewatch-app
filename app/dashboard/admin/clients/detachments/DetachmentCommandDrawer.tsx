'use client'

import { useEffect, useState, useTransition } from 'react'
import { useResetTimer } from '@/lib/hooks/use-reset-timer'
import Link from 'next/link'
import { toast } from 'sonner'
import { PanelRightOpen, FileText, Users, ExternalLink, ArrowRight, Pencil, Copy, CheckCircle2, ClipboardList, MapPin, Plus } from 'lucide-react'
import { useQuickFile } from '@/components/quick-file/use-quick-file'
import { cn } from '@/lib/utils'
import { TAP_MD } from '@/lib/ui/tap-target'
import type { CoverageHealth } from '@/lib/detachments/coverage'
import { Sheet, SheetContent, SheetTitle } from '@/components/ui/sheet'
import StatusPill from '@/components/admin/queue-page/StatusPill'
import type { StatusTone } from '@/components/admin/queue-page/tokens'
import EmployeeStatusPill from '@/components/status/EmployeeStatusPill'
import { DETACHMENT_TAXONOMY } from './detachment-config'
import { HEALTH_TINT, coverageHealthPinColor } from './map/pin-record'
import { GuardsTodayCard, AuthorizedHeadcountCard } from './detachment-stat-cards'
import { formatManhourDelta } from './command-drawer-helpers'
import { headcountCardPropsFrom } from './panel-data-helpers'
import { buildClipboardText, type DetachmentClipboardInput } from './detachment-clipboard'
import {
  getDetachmentCommandData, getDetachmentExperienceTrend,
  type DetachmentCommandData, type DetachmentExperienceTrend,
} from './command-drawer-data'
import type { MddbdoState } from '@/lib/demand/mddbdo'
import { formatTenure } from '@/lib/tenure'
import { todayPHT } from '@/lib/datetime/pht'
import WorkforceStrip from './map/WorkforceStrip'
import { ContactsStrip, SupervisorListNumber } from './DetachmentContactsStrip'
import { runSingleGeocode } from './geocode-actions'
import { addBreadcrumbLazy } from '@/lib/monitoring/sentry-lazy'
import { isNextRedirect } from '@/lib/offline/queue-handlers'
import { isSignedOutRejection } from '@/lib/auth/signed-out'
import { actionFailureText, maybeDoneText } from '@/lib/ui/failure-text'
import { noteServerReached, useSafeRefresh } from '@/lib/ui/safe-refresh'
import { sparklineSegments } from '@/lib/experience/sparkline'
import { fmtYears } from '@/lib/experience/format'
import { formatSignedYears, monthLabel } from '@/app/dashboard/admin/human-resources/experience/spark-format'

function fmtDate(iso: string | null): string {
  if (!iso) return '—'
  return new Date(iso).toLocaleString('en-PH', {
    timeZone: 'Asia/Manila', month: 'short', day: 'numeric',
  })
}

const MANHOUR_TONE: Record<string, string> = {
  over: 'bg-rose-50 border-rose-200 text-rose-700',
  under: 'bg-orange-50 border-orange-200 text-orange-700',
  ontarget: 'bg-green-50 border-green-200 text-green-700',
  none: 'bg-gray-50 border-gray-200 text-gray-500',
}

// MDDBDO compliance tones (mirror the roster Section VI palette).
const MDDBDO_TONE: Record<MddbdoState, string> = {
  compliant:    'bg-emerald-50 border-emerald-200 text-emerald-800',
  warning:      'bg-amber-50 border-amber-200 text-amber-800',
  noncompliant: 'bg-rose-50 border-rose-200 text-rose-800',
  undefined:    'bg-slate-50 border-slate-200 text-slate-600',
}
const MDDBDO_LABEL: Record<MddbdoState, string> = {
  compliant: 'Compliant', warning: 'Warning', noncompliant: 'Non-compliant', undefined: 'Insufficient data',
}

// Crew experience band-strip colors (fixed BANDS order).
const BAND_COLOR: Record<string, string> = {
  '<1y': 'bg-gray-300', '1-3y': 'bg-sky-300', '3-5y': 'bg-sky-500',
  '5-10y': 'bg-emerald-500', '10y+': 'bg-emerald-700', 'unknown': 'bg-gray-200',
}

function SectionHeader({ title, count, countTone, action }: {
  title: string; count?: number; countTone?: string; action?: React.ReactNode
}) {
  return (
    <div className="flex items-center mb-2">
      <p className="text-[10px] uppercase tracking-wide text-gray-400 font-semibold">{title}</p>
      {typeof count === 'number' && count > 0 && (
        <span className={`ml-1.5 px-1.5 rounded-full text-[10px] font-bold ${countTone ?? 'bg-gray-100 text-gray-600'}`}>{count}</span>
      )}
      {action && <span className="ml-auto text-[11px]">{action}</span>}
    </div>
  )
}

function Skeleton() {
  return (
    <div className="animate-pulse space-y-3 p-4">
      <div className="grid grid-cols-2 gap-3">
        <div className="h-20 bg-gray-100 rounded" />
        <div className="h-20 bg-gray-100 rounded" />
      </div>
      <div className="h-16 bg-gray-100 rounded" />
      <div className="h-24 bg-gray-100 rounded" />
    </div>
  )
}

export type DetachmentCommandDrawerProps = {
  open: boolean
  onOpenChange: (v: boolean) => void
  id: string
  name: string
  status: string
  detachmentId: string | null
  clipboard: DetachmentClipboardInput
  dcName: string | null
  dcContact: string | null
  area: string | null
  city: string
  rosterClusterIds: string[]
  canEdit: boolean
  /** Deployment-section access — gates the deployment quick-actions (Movements,
   *  Requests, Build roster), matching the per-pin "Staff this site" link gate.
   *  A clients-only admin never sees a deployment tool they can't open. */
  canRoster: boolean
  /** Deployment EDIT — "File movement" needs it (the server refuses a viewer); without it "File request" opens
   *  pinned to requests (lockKind). Defaults to false so a caller that forgets it never offers the dead-end form. */
  canFileMovement?: boolean
  // Opened programmatically (no Radix Trigger) → restore focus here on close.
  triggerRef?: React.RefObject<HTMLButtonElement | null>
  /** Literal pin health from the map, for the headcount card tint (pin ≡ drawer). */
  health?: CoverageHealth
  /** Called after a successful in-drawer re-geocode so the host can reload its own client state (map: clear pin cache + reload). The page
   *  itself needs no client refresh: runSingleGeocode revalidates on every ok path. After a REJECTED call (the pin may have been written with only
   *  the response lost) the drawer refreshes the page through the probe and calls this once that refresh has run, never while the server is unreachable. */
  onGeocoded?: () => void
}

// ── Crew experience (membership population — agrees with the #939 profile
//    card by construction; see the design spec for the population ruling) ──
const SPARK_W = 100
const SPARK_H = 24
/** Half the side of an isolated-point mark, in viewBox units. A dot at the
 *  series min/max sits exactly on the viewBox edge — unclamped it clips to a
 *  hairline (the #790 defect class), so clamp into the box like
 *  InteractiveSparkline does. */
const DOT_HALF = 0.5

function CrewSparkline({ points }: { points: { month: string; value: number | null }[] }) {
  const values = points.map((p) => p.value)
  const geom = sparklineSegments(values, SPARK_W, SPARK_H)
  if (geom.segments.length === 0 && geom.dots.length === 0) return null

  // Per-point hover <title> targets. Same scale math as sparklineSegments
  // (min/max over known values, y inverted); kept inline because segments
  // don't expose per-point coords for run members.
  const known = values.filter((v): v is number => v != null)
  const min = Math.min(...known)
  const max = Math.max(...known)
  const span = max - min
  const step = SPARK_W / (values.length - 1)

  return (
    <svg viewBox={`0 0 ${SPARK_W} ${SPARK_H}`} className="h-6 w-full" preserveAspectRatio="none"
      role="img" aria-label="Total experience, last 12 months">
      {geom.segments.map((pts, i) => (
        <polyline key={i} points={pts} fill="none" stroke="currentColor" strokeWidth={1.5}
          vectorEffect="non-scaling-stroke" strokeLinejoin="round" strokeLinecap="round" />
      ))}
      {geom.dots.map((d, i) => (
        <rect key={i}
          x={Math.min(Math.max(d.x, DOT_HALF), SPARK_W - DOT_HALF) - DOT_HALF}
          y={Math.min(Math.max(d.y, DOT_HALF), SPARK_H - DOT_HALF) - DOT_HALF}
          width={DOT_HALF * 2} height={DOT_HALF * 2} fill="currentColor" />
      ))}
      {points.map((p, i) =>
        p.value == null ? null : (
          <circle key={p.month} cx={i * step}
            cy={span === 0 ? SPARK_H / 2 : SPARK_H - ((p.value - min) / span) * SPARK_H}
            r={4} fill="transparent">
            <title>{`${monthLabel(p.month)} · ${fmtYears(p.value)} yrs`}</title>
          </circle>
        ),
      )}
    </svg>
  )
}

function CrewExperienceSection({ trend, loading, detailHref }: {
  trend: DetachmentExperienceTrend | null
  loading: boolean
  detailHref: string
}) {
  if (loading) {
    return (
      <section className="space-y-1.5">
        <SectionHeader title="Crew experience" />
        <div className="animate-pulse space-y-2">
          <div className="h-6 w-40 bg-gray-100 rounded" />
          <div className="h-6 bg-gray-100 rounded" />
          <div className="h-2.5 bg-gray-100 rounded-full" />
        </div>
      </section>
    )
  }
  if (!trend) return null
  const { headline, bands, crewSize, series, deltaChange, deltaSince, seriesFrom, seriesVisible } = trend
  // An all-null series draws nothing — an orphan "12 mo" caption over a blank
  // strip reads as a rendering bug (the #790 defect class), so the whole
  // series block hides with it. Also part of the fallback guard below: a
  // snapshot-only failure at a stale-series site still holds a valid
  // historical line, which must render (per the type's documented
  // null-headline + non-null-series combined state), not degrade.
  const seriesHasKnown = series?.some((p) => p.value != null) ?? false
  if (!headline && !bands && !seriesHasKnown) {
    // Nothing renderable from either source — degrade to a line, never
    // blank-as-zero.
    return (
      <section className="space-y-1.5">
        <SectionHeader title="Crew experience" />
        <p className="text-xs text-gray-500">Couldn’t load crew experience just now.</p>
      </section>
    )
  }

  const profileLink = seriesVisible ? (
    <Link href={`${detailHref}?tab=deployment`} className={cn(TAP_MD, 'inline-flex items-center text-blue-600 hover:underline')}>
      View experience →
    </Link>
  ) : undefined

  // Truly nobody here, now or in the window: say that, not "no start-date
  // data" (which claims the guards here are missing dates).
  const emptySite =
    !!headline && headline.counted === 0 && headline.unknown === 0 && !seriesHasKnown

  return (
    <section className="space-y-1.5">
      <SectionHeader title="Crew experience" action={profileLink} />
      {emptySite ? (
        <p className="text-xs text-gray-500">
          No guards with recorded service posted here in the last 12 months.
        </p>
      ) : headline && (
        <div className="flex items-baseline gap-2">
          <span className="text-lg font-semibold tabular-nums">
            {headline.totalYears != null ? `${fmtYears(headline.totalYears)} yrs` : '—'}
          </span>
          <span className="text-xs text-gray-500">
            {headline.counted > 0 ? (
              <>
                {headline.counted} counted
                {headline.avgYears != null && <> · {headline.avgYears.toFixed(1)} avg</>}
                {headline.unknown > 0 && <> · {headline.unknown} with no start date</>}
              </>
            ) : headline.unknown > 0 ? (
              // All-unknown crew: one honest phrase, not "no start-date data ·
              // N with no start date" saying the same thing twice.
              <>{headline.unknown} on roster · none with a start date on file</>
            ) : (
              'no start-date data'
            )}
          </span>
        </div>
      )}
      {seriesVisible && series && seriesHasKnown && (
        <div className="text-gray-700">
          {deltaChange != null && deltaSince && (
            <p className="text-xs">
              <span className={deltaChange >= 0 ? 'font-medium text-emerald-600' : 'font-medium text-red-600'}>
                {formatSignedYears(deltaChange)}
              </span>{' '}
              <span className="text-gray-500">since {monthLabel(deltaSince)}</span>
            </p>
          )}
          <CrewSparkline points={series} />
          <span className="text-[10px] uppercase tracking-wide text-gray-400">
            {seriesFrom ? `12 mo · from ${monthLabel(seriesFrom)}` : '12 mo'}
          </span>
        </div>
      )}
      {bands && crewSize > 0 && (
        <>
          <div className="flex h-2.5 w-full overflow-hidden rounded-full bg-gray-100">
            {bands.map((b) => {
              const pct = (b.count / crewSize) * 100
              return b.count > 0 ? (
                <div key={b.band} className={BAND_COLOR[b.band]} style={{ width: `${pct}%` }}
                  title={`${b.band}: ${b.count}`} />
              ) : null
            })}
          </div>
          <div className="flex flex-wrap gap-x-3 gap-y-0.5 text-[10px] text-gray-500">
            {bands.filter((b) => b.count > 0).map((b) => (
              <span key={b.band} className="inline-flex items-center gap-1">
                <span className={`inline-block h-2 w-2 rounded-full ${BAND_COLOR[b.band]}`} />
                {b.band} ({b.count})
              </span>
            ))}
          </div>
        </>
      )}
    </section>
  )
}

export default function DetachmentCommandDrawer(props: DetachmentCommandDrawerProps) {
  const { open, onOpenChange, id, name, status, detachmentId, area, city, rosterClusterIds, canEdit, canRoster, canFileMovement = false } = props
  const [data, setData] = useState<DetachmentCommandData | null>(null)
  const [loading, setLoading] = useState(false)
  const [reloadKey, setReloadKey] = useState(0)
  const [trend, setTrend] = useState<DetachmentExperienceTrend | null>(null)
  const [trendLoading, setTrendLoading] = useState(false)
  const [copied, setCopied] = useState(false)
  const flashTimer = useResetTimer()
  const [geocoding, startGeocode] = useTransition()
  const quickFile = useQuickFile()
  const [geoResult, setGeoResult] = useState<string | null>(null)
  const safeRefresh = useSafeRefresh()
  function onReGeocode() {
    setGeoResult(null)
    startGeocode(async () => {
      try {
        const res = await runSingleGeocode(id)
        // The server answered. An ok result revalidates the geocoding views itself (the one repaint owner: no client refresh); a returned error
        // revalidates nothing, so it runs a refresh an earlier rejected call left owed.
        const owed = noteServerReached()
        if ('error' in res) { setGeoResult(res.error); if (owed) void safeRefresh({ onRefreshed: () => props.onGeocoded?.() }); return }
        const suffix = res.suggestion ? ` — suggested: ${res.suggestion.placeName}` : ''
        setGeoResult(`Mapped — ${res.precision} via ${res.source}${suffix}`)
        props.onGeocoded?.()
      } catch (e) {
        // Inside a transition a rethrow would reach the error boundary. A redirect is navigating away; any other rejection may have written the
        // pin with only the response lost: fixed text, one breadcrumb, one probed refresh (none when signed out: the page read would hit /login).
        if (isNextRedirect(e)) return
        addBreadcrumbLazy('action.rejected', 'detachments:re-geocode')
        setGeoResult(actionFailureText(e, maybeDoneText('Re-geocode', 'mapped')))
        // The host's pins are client state the page refresh does not reach: once a refresh actually ran (the probe passed, now or on the later
        // Retry / `online` retry) it reloads them too; an unreachable server leaves the map as it is.
        if (!isSignedOutRejection(e)) void safeRefresh({ onRefreshed: () => props.onGeocoded?.() })
      }
    })
  }

  useEffect(() => {
    if (!open) return
    setGeoResult(null) // clear any stale result from the previously-opened pin
    let cancelled = false
    setLoading(true)
    getDetachmentCommandData(id)
      .then((d) => { if (!cancelled) { setData(d); setLoading(false) } })
      .catch(() => { if (!cancelled) { setData(null); setLoading(false) } })
    return () => { cancelled = true }
  }, [open, id, reloadKey])

  // Fired in parallel with getDetachmentCommandData — the two RPCs behind this
  // cost ~250 ms+ (whole-roster passes; see command-drawer-data.ts) and must
  // not sit on the drawer's critical path. The section has its own skeleton.
  useEffect(() => {
    if (!open) return
    let cancelled = false
    setTrend(null)
    setTrendLoading(true)
    getDetachmentExperienceTrend(id)
      .then((t) => { if (!cancelled) { setTrend(t); setTrendLoading(false) } })
      .catch(() => { if (!cancelled) { setTrend(null); setTrendLoading(false) } })
    return () => { cancelled = true }
  }, [open, id])

  const tax = DETACHMENT_TAXONOMY.find((t) => t.id === status)
  const detailHref = `/dashboard/admin/clients/detachments/${id}`
  const idofHref = `${detailHref}?tab=manhours`
  const rosterHref = rosterClusterIds.length > 1
    ? `/dashboard/supervisors-portal/roster?dets=${rosterClusterIds.join(',')}`
    : `/dashboard/supervisors-portal/roster?det=${id}`
  const movementsHref = `/dashboard/admin/deployment/guard-movement?det=${id}`
  const requestsHref = `/dashboard/admin/deployment/guard-request?det=${id}`
  const rosterBuilderHref = `/dashboard/admin/deployment/roster-builder?detachmentId=${id}`
  const manhourHref = `/dashboard/admin/manhour/manpower-deviation?detachment=${id}`
  const disciplineAllHref = `/dashboard/admin/discipline-cases`
  const guardDisciplineHref = (guardId: string) =>
    `/dashboard/admin/human-resources/employees/${guardId}?tab=discipline-information`

  async function onCopy() {
    try {
      await navigator.clipboard.writeText(buildClipboardText(props.clipboard, props.dcName, props.dcContact))
      setCopied(true)
      flashTimer.after(() => setCopied(false), 2000)
    } catch {
      toast.error('Copy failed — your browser may not allow clipboard access')
    }
  }

  const manhour = formatManhourDelta(data?.manhourDelta ?? null)
  // A sub is tinted 'pooled' whatever the pin said (its verdict sits on the main); before the data loads the pin's
  // own health (grey when opened from the masterlist) applies.
  const cardHealth: CoverageHealth | undefined = data?.base.pool.kind === 'pooled' ? 'pooled' : props.health
  const effHealth: CoverageHealth = cardHealth ?? 'grey'
  const headcountCard = data ? headcountCardPropsFrom({ ...data.base, name }) : null

  return (
    <Sheet open={open} onOpenChange={onOpenChange}>
      <SheetContent
        side="right"
        className="w-full sm:max-w-[480px] p-0 gap-0 flex flex-col"
        onCloseAutoFocus={(e) => {
          if (props.triggerRef?.current) {
            e.preventDefault()
            props.triggerRef.current.focus()
          }
        }}
      >
        {/* Header — tinted by coverage health (pin ≡ drawer). Defaults to grey
            (neutral) when opened without a pin, e.g. from the masterlist table. */}
        <div
          className="border-b border-gray-100 px-4 py-3 pr-10 border-l-4"
          style={{
            backgroundColor: HEALTH_TINT[effHealth],
            borderLeftColor: coverageHealthPinColor(effHealth),
          }}
        >
          <SheetTitle className="text-base flex items-center gap-2">
            {name}
            {tax && <StatusPill tone={tax.tone as StatusTone} label={tax.label} size="sm" />}
          </SheetTitle>
          <p className="text-xs text-gray-500 mt-0.5">
            {(detachmentId ?? '—')} · {(area ?? '—')} · {city} ·{' '}
            <Link href={detailHref} className={cn(TAP_MD, 'inline-flex items-center md:inline text-blue-600 hover:underline')}>Open detail page →</Link>
          </p>
        </div>

        {/* Body */}
        <div className="flex-1 overflow-y-auto px-4 py-3 space-y-4">
          {loading && !data ? <Skeleton /> : !data ? (
            <p className="p-4 text-sm text-gray-400">Failed to load drawer data.</p>
          ) : (
            <>
              {/* Who to call — DC + site phone. The other supervisors are already
                  listed (with numbers) in the Supervisors section below. */}
              <ContactsStrip id={id} contacts={data.base.contacts} onRetry={() => setReloadKey((k) => k + 1)} showOthers={false} />

              {/* Workforce strip — self-gating (renders null when no access) */}
              <WorkforceStrip detachmentId={id} />

              {/* Coverage today */}
              <section>
                <SectionHeader title="Coverage today" />
                <div className="grid grid-cols-1 gap-2">
                  <GuardsTodayCard rosterCounts={data.base.rosterCounts} thisDetachmentOnly={headcountCard?.poolLabel != null} />
                  {headcountCard && <AuthorizedHeadcountCard {...headcountCard} health={cardHealth} />}
                </div>
              </section>

              {/* MDDBDO — Mean Days Between Day-offs (same number as roster §VI). A sub has none of its own: its main's
                  pool carries it. */}
              <section>
                <SectionHeader
                  title="MDBDDO · mean days between day-offs"
                  action={<Link href={rosterHref} className={cn(TAP_MD, 'inline-flex items-center text-blue-600 hover:underline')}>View roster →</Link>}
                />
                {'pooledWith' in data.mddbdo ? (
                  <div className="rounded-lg border border-indigo-200 bg-indigo-50 px-3 py-2.5 text-sm font-medium text-indigo-700">
                    Pooled with {data.mddbdo.pooledWith}
                  </div>
                ) : (
                  <div className={`flex items-center justify-between gap-3 rounded-lg border px-3 py-2.5 ${MDDBDO_TONE[data.mddbdo.state]}`}>
                    <span className="text-xl font-bold tabular-nums">
                      {data.mddbdo.value === null ? '—' : `${data.mddbdo.value.toFixed(2)} days`}
                    </span>
                    <div className="text-right">
                      <p className="text-sm font-medium">{MDDBDO_LABEL[data.mddbdo.state]}</p>
                      <p className="text-[11px] opacity-80">{data.mddbdo.k === null ? 'Target —' : `Target ≤ ${data.mddbdo.k} days`}</p>
                    </div>
                  </div>
                )}
              </section>

              {/* Crew experience — trend sparkline, membership population, gated series */}
              <CrewExperienceSection trend={trend} loading={trendLoading} detailHref={detailHref} />

              {/* Manhours */}
              <section>
                <SectionHeader
                  title="Manhours · this period"
                  action={<Link href={manhourHref} className={cn(TAP_MD, 'inline-flex items-center text-blue-600 hover:underline')}>View manhours →</Link>}
                />
                <div className={`flex items-center gap-3 rounded-lg border px-3 py-2.5 ${MANHOUR_TONE[manhour.tone]}`}>
                  <span className="text-xl font-bold">
                    {data.manhourDelta === null ? '—' : (data.manhourDelta.deltaHrs > 0 ? '+' : '') + Math.round(data.manhourDelta.deltaHrs)}
                  </span>
                  <span className="text-sm font-medium">{manhour.text}</span>
                </div>
                {/* Augmentation (tenant-paid) / Temporary reduction — a SEPARATE
                    labelled line, never folded into billed (owner decision
                    2026-09-24). Hidden when there's no temporary authorization. */}
                {manhour.temporaryLabel && (
                  <p className={`mt-1.5 text-xs font-medium ${manhour.temporaryLabel.startsWith('+') ? 'text-emerald-600' : 'text-amber-600'}`}>
                    {manhour.temporaryLabel}
                  </p>
                )}
              </section>

              {/* Open discipline */}
              <section>
                <SectionHeader
                  title="Open discipline"
                  count={data.base.openIas}
                  countTone="bg-red-100 text-red-700"
                  action={<Link href={disciplineAllHref} className={cn(TAP_MD, 'inline-flex items-center text-blue-600 hover:underline')}>View all →</Link>}
                />
                {data.base.openIas === 0 ? (
                  <p className="text-sm text-green-700">✓ No open cases</p>
                ) : data.openIasVisible ? (
                  <ul className="space-y-1">
                    {data.openIas.map((r) => (
                      <li key={r.id} className="flex items-center justify-between gap-2 text-sm">
                        <span className="flex items-center gap-1.5 min-w-0">
                          <span className="text-red-600 shrink-0">⚑</span>
                          <Link href={guardDisciplineHref(r.guardId)} className={cn(TAP_MD, 'inline-flex items-center font-medium text-gray-800 hover:underline truncate')}>
                            {r.guardName}
                          </Link>
                          <span className="text-gray-400 shrink-0">·</span>
                          <span className="text-gray-600 truncate">{r.caseNo ?? '—'}</span>
                        </span>
                        <span className="text-[11px] text-gray-400 whitespace-nowrap shrink-0">{fmtDate(r.filedAt)}</span>
                      </li>
                    ))}
                  </ul>
                ) : (
                  <p className="text-sm text-gray-500">{data.base.openIas} open case{data.base.openIas !== 1 ? 's' : ''} — open discipline to view details.</p>
                )}
              </section>

              {/* Supervisors */}
              <section>
                <SectionHeader title="Supervisors" count={data.supervisors.length} countTone="bg-blue-100 text-blue-700" />
                {data.supervisors.length === 0 ? (
                  <p className="text-sm text-gray-400">No supervisors assigned.</p>
                ) : (
                  <ul className="space-y-1.5">
                    {data.supervisors.map((s) => (
                      <li key={s.id} className="flex items-center justify-between gap-2 text-sm">
                        <span className="flex items-center gap-2 min-w-0">
                          <EmployeeStatusPill status={s.status} size="sm" noticeSequence={s.awol_notice_sequence ?? undefined} />
                          <span className="min-w-0">
                            <span className="block font-medium text-gray-800 truncate">{s.name}</span>
                            {/* Numbers already loaded (PII-gated) for the contacts strip —
                                reused so the Supervisors list is tap-to-call too. */}
                            <SupervisorListNumber contacts={data.base.contacts} personId={s.id} onRetry={() => setReloadKey((k) => k + 1)} />
                          </span>
                        </span>
                        <span className="text-[11px] text-gray-500 text-right shrink-0 max-w-[45%]">
                          <span className="block">{s.position}{s.shift ? ` · ${s.shift}` : ''}</span>
                          {s.start_date && (() => {
                            const t = formatTenure(s.start_date, todayPHT())
                            return <span className="block text-gray-400">since {s.start_date}{t ? ` · ${t}` : ''}</span>
                          })()}
                        </span>
                      </li>
                    ))}
                  </ul>
                )}
                {data.activeCoverage.map((c, i) => (
                  <p key={i} className="text-[11px] text-gray-500 mt-1">↳ covered by <b>{c.name}</b>{c.until ? ` until ${fmtDate(c.until)}` : ''}</p>
                ))}
              </section>

              {/* Recent movements */}
              <section>
                <SectionHeader
                  title="Recent movements"
                  action={canRoster ? <Link href={movementsHref} className={cn(TAP_MD, 'inline-flex items-center text-blue-600 hover:underline')}>View all →</Link> : undefined}
                />
                {data.recentMovements.length === 0 ? (
                  <p className="text-sm text-gray-400">No recent movements.</p>
                ) : (
                  <ul className="space-y-2">
                    {data.recentMovements.map((m) => (
                      <li key={m.id} className="flex items-start justify-between gap-3 text-sm">
                        <div className="min-w-0">
                          <p className="font-medium text-gray-800 truncate">{m.guardName}</p>
                          <p className="text-xs text-gray-500 truncate">{m.movementType}</p>
                        </div>
                        <div className="flex flex-col items-end gap-1 shrink-0">
                          <span className="text-[11px] text-gray-400 whitespace-nowrap">{fmtDate(m.createdAt)}</span>
                          <StatusPill tone={m.status as StatusTone} size="sm" />
                        </div>
                      </li>
                    ))}
                  </ul>
                )}
              </section>
            </>
          )}
        </div>

        {/* Quick actions footer */}
        <div className="border-t border-gray-100 bg-gray-50 px-4 py-3">
          <p className="text-[10px] uppercase tracking-wide text-gray-400 font-semibold mb-2">Quick actions</p>
          <div className="grid grid-cols-3 gap-1.5 text-xs">
            {canEdit && <Qa href={detailHref} icon={<Pencil className="w-3.5 h-3.5" />} label="Edit" primary />}
            {!canEdit && <Qa href={detailHref} icon={<ExternalLink className="w-3.5 h-3.5" />} label="Open" primary />}
            <Qa href={idofHref} icon={<FileText className="w-3.5 h-3.5" />} label="View IDOF" />
            <Qa href={rosterHref} icon={<Users className="w-3.5 h-3.5" />} label="Roster" />
            {/* Full 201 picture (expired/expiring doc grids + chase-list PDF download). */}
            <Qa href={`/dashboard/admin/deployment/expiring-files/detachment/${id}`} icon={<FileText className="w-3.5 h-3.5" />} label="201 files" />
            {canEdit && <Qa href={`/dashboard/admin/clients/detachments/${id}/ddo`} icon={<ClipboardList className="w-3.5 h-3.5" />} label="Gen DDO" />}
            {canRoster && <Qa href={movementsHref} icon={<ArrowRight className="w-3.5 h-3.5" />} label="Movements" />}
            {canRoster && <Qa href={requestsHref} icon={<ArrowRight className="w-3.5 h-3.5" />} label="Requests" />}
            {canRoster && <Qa href={rosterBuilderHref} icon={<ClipboardList className="w-3.5 h-3.5" />} label="Build roster" />}
            <button
              type="button"
              onClick={onCopy}
              className={cn(TAP_MD, 'inline-flex items-center justify-center gap-1.5 rounded-md border border-gray-200 bg-white px-2 py-1.5 font-medium text-gray-700 hover:bg-gray-100')}
            >
              {copied ? <CheckCircle2 className="w-3.5 h-3.5 text-green-600" /> : <Copy className="w-3.5 h-3.5" />}
              {copied ? 'Copied' : 'Copy'}
            </button>
            {canEdit && (
              <button
                type="button"
                onClick={onReGeocode}
                disabled={geocoding}
                aria-busy={geocoding}
                className={cn(TAP_MD, 'inline-flex items-center justify-center gap-1.5 rounded-md border border-gray-200 bg-white px-2 py-1.5 font-medium text-gray-700 hover:bg-gray-100 disabled:opacity-60')}
              >
                <MapPin className="w-3.5 h-3.5" />
                {geocoding ? 'Mapping…' : 'Re-geocode'}
              </button>
            )}
          </div>
          {canRoster && (
            <div className={cn('grid gap-2 mt-2', canFileMovement ? 'grid-cols-2' : 'grid-cols-1')}>
              {canFileMovement && (
                <button
                  type="button"
                  onClick={() => quickFile.open({
                    kind: 'movement',
                    audience: 'admin',
                    scope: { mode: 'scoped', detachmentIds: [id] },
                    detachment: { id, label: name },
                    detachments: [{ id, name }],
                  })}
                  className={cn(TAP_MD, 'inline-flex items-center justify-center gap-1.5 rounded-md border border-blue-200 bg-white px-2 py-1.5 text-xs font-medium text-blue-700 hover:bg-blue-50')}
                >
                  <Plus className="w-3.5 h-3.5" aria-hidden="true" />
                  File movement
                </button>
              )}
              <button
                type="button"
                onClick={() => quickFile.open({
                  kind: 'request',
                  lockKind: !canFileMovement,
                  audience: 'admin',
                  scope: { mode: 'scoped', detachmentIds: [id] },
                  detachment: { id, label: name },
                })}
                className={cn(TAP_MD, 'inline-flex items-center justify-center gap-1.5 rounded-md border border-teal-200 bg-white px-2 py-1.5 text-xs font-medium text-teal-700 hover:bg-teal-50')}
              >
                <Plus className="w-3.5 h-3.5" aria-hidden="true" />
                File request
              </button>
            </div>
          )}
          {geoResult && (
            <p className="mt-2 text-[11px] text-gray-600" role="status">{geoResult}</p>
          )}
        </div>
      </SheetContent>
    </Sheet>
  )
}

function Qa({ href, icon, label, primary }: { href: string; icon: React.ReactNode; label: string; primary?: boolean }) {
  return (
    <Link
      href={href}
      className={cn(
        TAP_MD,
        'inline-flex items-center justify-center gap-1.5 rounded-md px-2 py-1.5 font-medium',
        primary ? 'bg-blue-600 text-white hover:bg-blue-700' : 'border border-gray-200 bg-white text-gray-700 hover:bg-gray-100',
      )}
    >
      {icon}{label}
    </Link>
  )
}
