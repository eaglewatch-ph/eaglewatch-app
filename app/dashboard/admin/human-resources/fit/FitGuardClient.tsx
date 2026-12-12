'use client'
import { useEffect, useRef, useState, useTransition } from 'react'
import { useRouter } from 'next/navigation'
import Link from 'next/link'
import {
  ShieldCheck, Fingerprint, GraduationCap, MapPinned, TriangleAlert, Info, Navigation,
  Building2, ExternalLink, Hash, Clock, Briefcase, Cake, Ruler, User, type LucideIcon,
} from 'lucide-react'
import EmployeePicker from '@/components/pickers/EmployeePicker'
import { EMPLOYEE_ASSIGNABLE_STATUSES } from '@/lib/employee-statuses'
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card'
import { Checkbox } from '@/components/ui/checkbox'
import { Label } from '@/components/ui/label'
import { Skeleton } from '@/components/ui/skeleton'
import { cn } from '@/lib/utils'
import { TAP_MD, TAP_SLOP_FIXED_MD } from '@/lib/ui/tap-target'
import { whenStreamSettled } from '@/lib/ui/stream-settled'
import { monthsBetween } from '@/lib/fit/subscores'
import { ageOnDate } from '@/lib/screening/age'
import { BANDS, BAND_COLORS, BAND_LABELS } from '@/lib/experience/constants'
import { PlacementMapDynamic } from '../placement-finder/PlacementMap.dynamic'
import { SiteCard } from '../placement-finder/SiteCard'
import { loadCrewExperienceBands } from '../placement-finder/actions'
import { FitScoreBreakdown } from './FitScoreBreakdown'
import { suggestBetterPlacements, roadCheckTopPlacements, type SuggestResult } from './actions'
import type { GuardFitView } from '@/lib/fit/data'
import { useToday } from '@/lib/datetime/today-context'

function fmtDuration(months: number | null): string | null {
  if (months == null || months < 0) return null
  const y = Math.floor(months / 12)
  const m = months % 12
  if (y === 0 && m === 0) return 'this month'
  return [y > 0 ? `${y}y` : null, m > 0 ? `${m}m` : null].filter(Boolean).join(' ')
}


export function FitGuardClient({ initialGuardId, initialGuardLabel }: { initialGuardId: string | null; initialGuardLabel: string | null }) {
  const router = useRouter()
  const [guardId, setGuardId] = useState(initialGuardId)
  const [view, setView] = useState<GuardFitView | null>(null)
  const [err, setErr] = useState('')
  const [onlyNeed, setOnlyNeed] = useState(true)
  const [onlyQualified, setOnlyQualified] = useState(false)
  const [selectedId, setSelectedId] = useState<string | null>(null)
  const [pinMode, setPinMode] = useState<'default' | 'experience'>('default')
  const [bandByDet, setBandByDet] = useState<Record<string, string> | null>(null)
  const [roadChecks, setRoadChecks] = useState<Record<string, { roadKm: number; minutes: number }>>({})
  const [pending, start] = useTransition()
  // True only while the page-load run is parked behind the stream. Not a
  // transition: an async transition held open keeps every other router update
  // on the page entangled behind it (lib/ui/stream-settled.ts).
  const [waiting, setWaiting] = useState(false)
  // Bumped by every run: a slower earlier run never overwrites a newer one.
  const runGenRef = useRef(0)
  // Set by the first thing the USER changes; only the page-load run defers.
  const userChangedRef = useRef(false)

  function run(id: string) {
    const gen = ++runGenRef.current
    setErr('')
    const dispatch = () => start(async () => {
      if (runGenRef.current !== gen) return
      const r: SuggestResult = await suggestBetterPlacements({ guardId: id, onlyNeed, onlyEligible: onlyQualified })
      if (runGenRef.current !== gen) return
      if ('error' in r) { setErr(r.error); setView(null) } else setView(r.view)
    })
    if (userChangedRef.current) { setWaiting(false); dispatch(); return }
    // The page-load run (the effect below fires on mount): not before the page
    // has finished streaming in (lib/ui/stream-settled.ts).
    setWaiting(true)
    void whenStreamSettled().then(() => {
      if (runGenRef.current !== gen) return
      setWaiting(false)
      dispatch()
    })
  }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  useEffect(() => { if (guardId) run(guardId) }, [guardId, onlyNeed, onlyQualified])

  return (
    <div className="grid gap-4 lg:grid-cols-[460px_1fr]">
      <div className="space-y-3">
        {!initialGuardId && (
          <EmployeePicker
            name="fit_guard" recentKey="fit" defaultValue={guardId ?? ''} defaultLabel={initialGuardLabel ?? ''}
            placeholder="Search by name or guard code…" searchOpts={{ statusIn: EMPLOYEE_ASSIGNABLE_STATUSES }}
            showTrainingBadge
            onChange={(e) => { userChangedRef.current = true; setGuardId(e?.id ?? null); if (e) router.replace(`/dashboard/admin/human-resources/fit?employeeId=${e.id}`) }}
          />
        )}

        {!guardId && !view && (
          <div className="flex flex-col items-center gap-2 rounded-xl border border-dashed bg-muted/30 px-6 py-12 text-center">
            <Navigation className="size-7 text-muted-foreground" aria-hidden />
            <p className="text-sm font-medium">Pick a guard to see their best-fit sites</p>
            <p className="max-w-sm text-sm text-muted-foreground">Search above, or open this from a guard&apos;s profile via &ldquo;Suggest better placements.&rdquo;</p>
          </div>
        )}

        {err && (
          <div className="flex items-center gap-2 rounded-lg border border-destructive/40 bg-destructive/5 p-3 text-sm text-destructive" role="alert">
            <TriangleAlert className="size-4 shrink-0" aria-hidden /> {err}
          </div>
        )}

        {(pending || waiting) && <ScoringSkeleton />}

        {!(pending || waiting) && view && (
          <>
            <GuardSummary view={view} />

            {!view.origin && (
              <Banner tone="warn" icon={TriangleAlert}>
                No home geocode or current site — distance can&apos;t be measured for this guard yet. Add a home address
                (auto-geocodes on save) or run the pool geocode under Weights.
              </Banner>
            )}
            {view.origin?.source === 'current_site' && (
              <Banner tone="muted" icon={Info}>
                Home not geocoded yet, so distance isn&apos;t counted in the score. The km below are from {view.origin.label} for reference only — run the pool geocode (Weights) to factor real commute.
              </Banner>
            )}

            <div className="flex flex-wrap items-center gap-4">
              <div className="flex items-center gap-2">
                <Checkbox id="onlyNeed" className={TAP_SLOP_FIXED_MD} checked={onlyNeed} onCheckedChange={(v) => { userChangedRef.current = true; setOnlyNeed(v === true) }} />
                <Label htmlFor="onlyNeed" className={cn(TAP_MD, 'text-sm font-normal')}>Open need only</Label>
              </div>
              <div className="flex items-center gap-2">
                <Checkbox id="onlyQualified" className={TAP_SLOP_FIXED_MD} checked={onlyQualified} onCheckedChange={(v) => { userChangedRef.current = true; setOnlyQualified(v === true) }} />
                <Label htmlFor="onlyQualified" className={cn(TAP_MD, 'text-sm font-normal')}>Qualified only</Label>
              </div>
              {view.sites.length > 0 && (
                <>
                  <span className="ml-auto text-xs text-muted-foreground tabular-nums">{view.sites.length} sites</span>
                  <button
                    type="button"
                    className="inline-flex min-h-[44px] min-w-[44px] items-center justify-center text-xs font-medium text-blue-600 hover:underline disabled:opacity-50"
                    disabled={pending}
                    onClick={() => start(async () => {
                      const top = view.sites.slice(0, 3).map((s) => s.detachmentId)
                      const r = await roadCheckTopPlacements(guardId!, top)
                      if (!r.ok) { setErr(r.error); return }
                      setRoadChecks((prev) => ({ ...prev, ...Object.fromEntries(r.routes.map((x) => [x.detachmentId, x])) }))
                    })}
                    title="Fetch real road routes for the top 3 sites (cached afterward)"
                  >
                    Road-check top 3
                  </button>
                </>
              )}
            </div>

            {view.sites.length === 0 ? (
              <p className="rounded-lg border border-dashed bg-muted/30 p-6 text-center text-sm text-muted-foreground">
                No matching sites for the current filters.
              </p>
            ) : (
              <ul className="space-y-2">
                {view.sites.map((s) => (
                  <li key={s.detachmentId}>
                    <SiteCard
                      site={s}
                      selected={selectedId === s.detachmentId}
                      onSelect={() => setSelectedId(s.detachmentId)}
                      score={s.fit.overall}
                      breakdown={<FitScoreBreakdown fit={s.fit} compact />}
                      searchedGuardYears={view.searchedGuardYears}
                    />
                    {roadChecks[s.detachmentId] && (
                      <p className="mt-1 pl-1 text-[11px] text-indigo-700">
                        Road route: {roadChecks[s.detachmentId].roadKm} km ·{' '}
                        {Math.floor(roadChecks[s.detachmentId].minutes / 60) > 0
                          ? `${Math.floor(roadChecks[s.detachmentId].minutes / 60)}h ${roadChecks[s.detachmentId].minutes % 60}m`
                          : `${roadChecks[s.detachmentId].minutes}m`} (congestion-adjusted)
                      </p>
                    )}
                  </li>
                ))}
              </ul>
            )}
          </>
        )}
      </div>

      <div className="lg:sticky lg:top-4 space-y-2">
        <div className="flex items-center gap-2 text-xs">
          <span className="text-muted-foreground">Pins:</span>
          <button
            type="button"
            onClick={() => setPinMode('default')}
            aria-pressed={pinMode === 'default'}
            className={cn(TAP_MD, 'inline-flex items-center md:inline-block px-2 py-0.5 rounded', pinMode === 'default' ? 'bg-blue-600 text-white' : 'bg-gray-100 text-gray-700')}
          >
            Need
          </button>
          <button
            type="button"
            onClick={async () => {
              setPinMode('experience')
              if (bandByDet === null) {
                const b = await loadCrewExperienceBands()
                setBandByDet(b)
              }
            }}
            aria-pressed={pinMode === 'experience'}
            className={cn(TAP_MD, 'inline-flex items-center md:inline-block px-2 py-0.5 rounded', pinMode === 'experience' ? 'bg-blue-600 text-white' : 'bg-gray-100 text-gray-700')}
          >
            Crew experience
          </button>
        </div>
        {pinMode === 'experience' && (
          <div className="flex flex-wrap items-center gap-2 text-[11px] text-muted-foreground">
            {BANDS.map((b) => (
              <span key={b} className="inline-flex items-center gap-1">
                <span className="inline-block w-3 h-3 rounded-full" style={{ backgroundColor: BAND_COLORS[b] }} />
                {BAND_LABELS[b]}
              </span>
            ))}
          </div>
        )}
        <div className="h-[70dvh] overflow-hidden rounded-xl border">
          <PlacementMapDynamic
            origin={view?.origin ? { lat: view.origin.lat, lng: view.origin.lng, label: view.origin.label } : null}
            sites={view?.sites ?? []}
            selectedId={selectedId}
            onSelect={setSelectedId}
            stage={2}
            loading={pending}
            colorMode={pinMode}
            experienceBandByDet={bandByDet ?? undefined}
          />
        </div>
      </div>
    </div>
  )
}

function Banner({ tone, icon: Icon, children }: { tone: 'warn' | 'muted'; icon: LucideIcon; children: React.ReactNode }) {
  return (
    <div
      className={cn(
        'flex items-start gap-2 rounded-lg border p-2.5 text-xs',
        tone === 'warn'
          ? 'border-amber-200 bg-amber-50 text-amber-800 dark:border-amber-900/60 dark:bg-amber-950/40 dark:text-amber-200'
          : 'border-border bg-muted/40 text-muted-foreground',
      )}
    >
      <Icon className="mt-px size-3.5 shrink-0" aria-hidden />
      <span>{children}</span>
    </div>
  )
}

function Stat({ icon: Icon, label, value, emphasize }: { icon: LucideIcon; label: string; value: string; emphasize?: boolean }) {
  return (
    <div className="flex items-center gap-1.5">
      <Icon className="size-3.5 text-muted-foreground" aria-hidden />
      <span className="text-muted-foreground">{label}</span>
      <span className={cn('font-medium tabular-nums', emphasize ? 'text-foreground' : 'text-foreground')}>{value}</span>
    </div>
  )
}

function GuardSummary({ view }: { view: GuardFitView }) {
  const today = useToday() // server-computed PHT day (render-time read)
  const g = view.inputs
  const s = g.guard.signals
  const training = s.training.enrolled ? (s.training.requiredComplete ? 'complete' : `${Math.round(s.training.overallPct ?? 0)}%`) : '—'
  const home = g.hasHomeGeocode ? 'geocoded' : g.city ? 'on file' : 'none'
  const atSite = fmtDuration(monthsBetween(g.currentSiteSince, today))
  const tenure = fmtDuration(monthsBetween(g.guard.startDate, today))
  const age = g.guard.birth_date ? String(ageOnDate(g.guard.birth_date, today)) : '—'
  const height = g.guard.height_feet != null ? `${g.guard.height_feet}'${g.guard.height_inches ?? 0}"` : '—'
  const gender = g.gender ? g.gender.charAt(0).toUpperCase() + g.gender.slice(1) : '—'
  return (
    <Card className="gap-3">
      <CardHeader>
        <CardTitle className="text-base">
          <Link
            href={`/dashboard/admin/human-resources/employees/${g.guard.id}`}
            className={cn(TAP_MD, 'inline-flex items-center gap-1 hover:underline')}
          >
            {g.fullName}
            <ExternalLink className="size-3.5 text-muted-foreground" aria-hidden />
          </Link>
        </CardTitle>
        <p className="text-xs capitalize text-muted-foreground">{g.guard.status.replace(/_/g, ' ')}</p>
      </CardHeader>
      <CardContent className="space-y-2.5 text-xs">
        <div className="space-y-1">
          <Stat icon={Hash} label="Guard code" value={g.guardCode ?? '—'} />
          <Stat icon={Building2} label="Detachment" value={g.detachmentName ?? '—'} />
        </div>
        <div className="flex flex-wrap gap-x-4 gap-y-1.5">
          <Stat icon={Cake} label="Age" value={age} />
          <Stat icon={Ruler} label="Height" value={height} />
          <Stat icon={User} label="Gender" value={gender} />
        </div>
        <div className="space-y-1">
          <Stat icon={Briefcase} label="Tenure at Eaglewatch" value={tenure ?? '—'} />
          <Stat icon={Clock} label="Tenure at Current Site" value={atSite ?? '—'} />
        </div>
        <div className="flex flex-wrap gap-x-4 gap-y-1.5 border-t pt-2.5">
          <Stat icon={ShieldCheck} label="IAS" value={s.iasCaseCount + (s.iasPenaltyTotal ? ` (${s.iasPenaltyTotal}d)` : '')} emphasize={s.iasCaseCount > 0} />
          <Stat icon={Fingerprint} label="Violations" value={String(s.violationCount)} emphasize={s.violationCount > 0} />
          <Stat icon={GraduationCap} label="Training" value={training} />
          <Stat icon={MapPinned} label="Home" value={home} />
        </div>
      </CardContent>
    </Card>
  )
}

function ScoringSkeleton() {
  return (
    <div className="space-y-2" aria-busy="true" aria-label="Scoring sites">
      <Skeleton className="h-[4.5rem] w-full rounded-xl" />
      {Array.from({ length: 4 }).map((_, i) => (
        <Skeleton key={i} className="h-32 w-full rounded-xl" />
      ))}
    </div>
  )
}
