'use client'
import { useEffect, useRef, useState } from 'react'
import { useRouter } from 'next/navigation'
import Link from 'next/link'
import {
  ShieldCheck, Fingerprint, GraduationCap, MapPinned, TriangleAlert, Info,
  Building2, ExternalLink, Hash, Clock, Briefcase, Cake, Ruler, User, type LucideIcon,
} from 'lucide-react'
import EmployeePicker from '@/components/pickers/EmployeePicker'
import { EMPLOYEE_ASSIGNABLE_STATUSES } from '@/lib/employee-statuses'
import { Panel } from '@/components/ui/panel'
import { EmptyState } from '@/components/ui/empty-state'
import { SegmentedToggle } from '@/components/ui/segmented-toggle'
import { Checkbox } from '@/components/ui/checkbox'
import { Label } from '@/components/ui/label'
import { Skeleton } from '@/components/ui/skeleton'
import { Button } from '@/components/ui/button'
import { LoadFailedAlert } from '@/components/ui/load-failed-alert'
import { addBreadcrumbLazy } from '@/lib/monitoring/sentry-lazy'
import { noteServerReached, useSafeRefresh } from '@/lib/ui/safe-refresh'
import { actionFailureText } from '@/lib/ui/failure-text'
import { isSignedOutRejection } from '@/lib/auth/signed-out'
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
  const safeRefresh = useSafeRefresh()
  const [guardId, setGuardId] = useState(initialGuardId)
  const [guardLabel, setGuardLabel] = useState(initialGuardLabel)
  // The guard the URL named at the last render, and a key that re-seeds the picker when the URL (not the picker) moved.
  const [urlGuardId, setUrlGuardId] = useState(initialGuardId)
  const [pickerKey, setPickerKey] = useState(0)
  const [view, setView] = useState<GuardFitView | null>(null)
  const [err, setErr] = useState('')
  const [onlyNeed, setOnlyNeed] = useState(true)
  const [onlyQualified, setOnlyQualified] = useState(false)
  const [selectedId, setSelectedId] = useState<string | null>(null)
  const [pinMode, setPinMode] = useState<'default' | 'experience'>('default')
  const [bandByDet, setBandByDet] = useState<Record<string, string> | null>(null)
  const [bandErr, setBandErr] = useState('')
  const [roadChecks, setRoadChecks] = useState<Record<string, { roadKm: number; minutes: number }>>({})
  const [roadBusy, setRoadBusy] = useState(false)
  const [roadErr, setRoadErr] = useState('')
  // Plain state, not a transition: an async transition held open keeps every other router update
  // on the page entangled behind it (lib/ui/stream-settled.ts).
  const [loading, setLoading] = useState(false)
  // Bumped by every run: only the latest one may set the list, the error and the loading state.
  const runGenRef = useRef(0)
  // Bumped by every road check and by every change of guard.
  const roadGenRef = useRef(0)
  const bandsAskedRef = useRef(false)
  // Set by the first thing the USER changes; only the page-load run defers.
  const userChangedRef = useRef(false)

  /** Nothing measured or ranked for the earlier guard stays on screen. */
  function showGuard(id: string | null) {
    setGuardId(id)
    setView(null)
    setErr('')
    setSelectedId(null)
    setRoadChecks({})
    setRoadBusy(false)
    setRoadErr('')
  }

  // Back, Forward or a link changed ?employeeId=: the page follows it.
  if (initialGuardId !== urlGuardId) {
    setUrlGuardId(initialGuardId)
    if (initialGuardId !== guardId) {
      showGuard(initialGuardId)
      setGuardLabel(initialGuardLabel)
      setPickerKey((k) => k + 1)
    }
  }

  function run(id: string) {
    const gen = ++runGenRef.current
    setErr('')
    setRoadErr('')
    setLoading(true)
    const dispatch = async () => {
      if (runGenRef.current !== gen) return
      try {
        const r: SuggestResult = await suggestBetterPlacements({ guardId: id, onlyNeed, onlyEligible: onlyQualified })
        // These three actions only read: run the refresh an earlier rejected call still owes, even when this answer is superseded.
        if (noteServerReached()) void safeRefresh()
        if (runGenRef.current !== gen) return
        if ('error' in r) { setErr(r.error); setView(null) } else setView(r.view)
      } catch (e) {
        if (runGenRef.current !== gen) return
        addBreadcrumbLazy('action.rejected', 'human-resources:fit:suggest')
        setView(null)
        setErr(actionFailureText(e, "Couldn't load the site suggestions. Check your connection and try again."))
        if (!isSignedOutRejection(e)) void safeRefresh()
      }
      setLoading(false)
    }
    if (userChangedRef.current) { void dispatch(); return }
    // The page-load run (the effect below fires on mount): not before the page
    // has finished streaming in (lib/ui/stream-settled.ts).
    void whenStreamSettled().then(dispatch)
  }
  useEffect(() => {
    if (guardId) { run(guardId); return }
    runGenRef.current++
    setLoading(false)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [guardId, onlyNeed, onlyQualified])
  useEffect(() => { roadGenRef.current++ }, [guardId])

  function chooseGuard(e: { id: string; full_name: string | null } | null) {
    userChangedRef.current = true
    showGuard(e?.id ?? null)
    setGuardLabel(e?.full_name ?? null)
    router.replace(e ? `/dashboard/admin/human-resources/fit?employeeId=${e.id}` : '/dashboard/admin/human-resources/fit')
  }

  async function roadCheck(id: string, detachmentIds: string[]) {
    const gen = ++roadGenRef.current
    setRoadErr('')
    setRoadBusy(true)
    try {
      const r = await roadCheckTopPlacements(id, detachmentIds)
      if (noteServerReached()) void safeRefresh()
      if (roadGenRef.current !== gen) return
      if (!r.ok) setRoadErr(r.error)
      else setRoadChecks((prev) => ({ ...prev, ...Object.fromEntries(r.routes.map((x) => [x.detachmentId, x])) }))
    } catch (e) {
      if (roadGenRef.current !== gen) return
      addBreadcrumbLazy('action.rejected', 'human-resources:fit:road-check')
      setRoadErr(actionFailureText(e, 'Road check failed — check your connection and try again.'))
      if (!isSignedOutRejection(e)) void safeRefresh()
    }
    setRoadBusy(false)
  }

  async function loadBands() {
    if (bandByDet !== null || bandsAskedRef.current) return
    bandsAskedRef.current = true
    setBandErr('')
    try {
      const bands = await loadCrewExperienceBands()
      if (noteServerReached()) void safeRefresh()
      setBandByDet(bands)
    } catch (e) {
      addBreadcrumbLazy('action.rejected', 'human-resources:fit:crew-experience')
      setBandErr(actionFailureText(e, "Couldn't load crew experience. Check your connection and try again."))
      if (!isSignedOutRejection(e)) void safeRefresh()
    }
    bandsAskedRef.current = false
  }

  return (
    // min-w-0 / minmax(0,…): a long site line must not widen the page on a phone.
    <div className="grid grid-cols-1 gap-4 lg:grid-cols-[460px_minmax(0,1fr)]">
      <div className="min-w-0 space-y-3">
        <EmployeePicker
          key={pickerKey}
          name="fit_guard" recentKey="fit" defaultValue={guardId ?? ''} defaultLabel={guardLabel ?? ''}
          placeholder="Search by name or guard code…" searchOpts={{ statusIn: EMPLOYEE_ASSIGNABLE_STATUSES }}
          showTrainingBadge
          onChange={chooseGuard}
        />

        {!guardId && (
          <EmptyState
            kind="nothing-yet"
            message={<>Pick a guard to see which sites fit them best. Search above, or open this from a guard&apos;s profile with &ldquo;Suggest better placements&rdquo;.</>}
          />
        )}

        {err && guardId && <LoadFailedAlert what="the site suggestions" error={err} onRetry={() => { userChangedRef.current = true; run(guardId) }} />}

        {loading && <ScoringSkeleton />}

        {!loading && view && guardId && (
          <>
            <GuardSummary view={view} />

            {!view.origin && (
              <Banner tone="warn" icon={TriangleAlert}>
                This guard&apos;s home address isn&apos;t on the map yet and {view.inputs.detachmentId ? "their current site can't be measured from" : 'they have no current site'}, so distance can&apos;t be measured.
                Add a home address on their profile, or use &ldquo;Find home addresses&rdquo; on the Weights page.
              </Banner>
            )}
            {view.origin?.source === 'current_site' && (
              <Banner tone="muted" icon={Info}>
                This guard&apos;s home address isn&apos;t on the map yet, so distance isn&apos;t counted in the score. The km shown are from
                their {view.origin.label}, for reference only. Use &ldquo;Find home addresses&rdquo; on the Weights page to count the commute.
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
                  <span className="ml-auto text-xs text-muted-foreground tabular-nums">{view.sites.length} {view.sites.length === 1 ? 'site' : 'sites'}</span>
                  {view.origin?.source === 'home' && (
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      className={TAP_MD}
                      disabled={roadBusy}
                      onClick={() => void roadCheck(guardId, view.sites.slice(0, 3).map((x) => x.detachmentId))}
                      title="Fetch real road routes (kept for next time)"
                    >
                      {roadBusy ? 'Checking road travel…' : view.sites.length === 1 ? 'Check road travel for this site' : `Check road travel for the top ${Math.min(3, view.sites.length)}`}
                    </Button>
                  )}
                </>
              )}
            </div>

            {roadErr && view.origin?.source === 'home' && (
              <div role="alert" className="flex flex-wrap items-center gap-2 text-sm text-danger-fg">
                <p className="min-w-0 flex-1 break-words">{roadErr}</p>
                <Button type="button" variant="outline" size="sm" className={TAP_MD} onClick={() => void roadCheck(guardId, view.sites.slice(0, 3).map((x) => x.detachmentId))}>
                  Retry
                </Button>
              </div>
            )}

            {view.sites.length === 0 ? (
              !view.origin ? (
                <EmptyState kind="nothing-yet" message="Sites can't be ranked until this guard has a location." />
              ) : onlyNeed || onlyQualified ? (
                <EmptyState
                  kind="no-match"
                  message="No sites match these filters."
                  onClearFilters={() => { userChangedRef.current = true; setOnlyNeed(false); setOnlyQualified(false) }}
                />
              ) : (
                <EmptyState kind="nothing-yet" message={`No other sites within 100 km of this guard's ${view.origin.source === 'home' ? 'home' : 'current site'}.`} />
              )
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
                      <p className="mt-1 pl-1 text-xs text-info-fg">
                        By road: {roadChecks[s.detachmentId].roadKm} km ·{' '}
                        {Math.floor(roadChecks[s.detachmentId].minutes / 60) > 0
                          ? `${Math.floor(roadChecks[s.detachmentId].minutes / 60)}h ${roadChecks[s.detachmentId].minutes % 60}m`
                          : `${roadChecks[s.detachmentId].minutes}m`}, allowing for traffic
                      </p>
                    )}
                  </li>
                ))}
              </ul>
            )}
          </>
        )}
      </div>

      <div className="min-w-0 space-y-2 lg:sticky lg:top-4">
        <div className="flex flex-wrap items-center gap-2 text-xs">
          <span className="text-muted-foreground" aria-hidden>Pins:</span>
          <SegmentedToggle
            label="Map pin colours"
            options={[{ value: 'default', label: 'Need' }, { value: 'experience', label: 'Crew experience' }]}
            value={pinMode}
            onChange={(v) => { setPinMode(v); if (v === 'experience') void loadBands() }}
          />
        </div>
        {pinMode === 'experience' && bandErr && <LoadFailedAlert what="crew experience" error={bandErr} onRetry={() => void loadBands()} />}
        {pinMode === 'experience' && !bandErr && (
          <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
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
            loading={loading}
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
        tone === 'warn' ? 'border-warning-border bg-warning-surface text-warning-fg' : 'border-border bg-muted text-muted-foreground',
      )}
    >
      <Icon className="mt-px size-3.5 shrink-0" aria-hidden />
      <span className="min-w-0 break-words">{children}</span>
    </div>
  )
}

function Stat({ icon: Icon, label, value }: { icon: LucideIcon; label: string; value: string }) {
  return (
    <div className="flex min-w-0 items-center gap-1.5">
      <Icon className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
      <span className="text-muted-foreground">{label}</span>
      <span className="min-w-0 break-words font-medium tabular-nums text-foreground">{value}</span>
    </div>
  )
}

function GuardSummary({ view }: { view: GuardFitView }) {
  const today = useToday() // server-computed PHT day (render-time read)
  const g = view.inputs
  const s = g.guard.signals
  const training = s.training.enrolled ? (s.training.requiredComplete ? 'complete' : `${Math.round(s.training.overallPct ?? 0)}%`) : '—'
  const home = g.hasHomeGeocode ? 'on the map' : g.city ? 'address on file' : 'none'
  const atSite = fmtDuration(monthsBetween(g.currentSiteSince, today))
  const tenure = fmtDuration(monthsBetween(g.guard.startDate, today))
  const age = g.guard.birth_date ? String(ageOnDate(g.guard.birth_date, today)) : '—'
  const height = g.guard.height_feet != null ? `${g.guard.height_feet}'${g.guard.height_inches ?? 0}"` : '—'
  const gender = g.gender ? g.gender.charAt(0).toUpperCase() + g.gender.slice(1) : '—'
  return (
    <Panel
      title={
        <Link href={`/dashboard/admin/human-resources/employees/${g.guard.id}`} className={cn(TAP_MD, 'inline-flex items-center gap-1 hover:underline')}>
          {g.fullName}
          <ExternalLink className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
        </Link>
      }
    >
      <div className="space-y-2.5 text-xs">
        <p className="capitalize text-muted-foreground">{g.guard.status.replace(/_/g, ' ')}</p>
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
          <Stat icon={Clock} label="Tenure at current site" value={atSite ?? '—'} />
        </div>
        <div className="flex flex-wrap gap-x-4 gap-y-1.5 border-t pt-2.5">
          <Stat icon={ShieldCheck} label="IAS cases" value={s.iasCaseCount + (s.iasPenaltyTotal ? ` (${s.iasPenaltyTotal}d)` : '')} />
          <Stat icon={Fingerprint} label="Biometric violations" value={String(s.violationCount)} />
          <Stat icon={GraduationCap} label="Training" value={training} />
          <Stat icon={MapPinned} label="Home" value={home} />
        </div>
      </div>
    </Panel>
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
