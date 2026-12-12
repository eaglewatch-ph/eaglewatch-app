'use client'
import { whenStreamSettled } from '@/lib/ui/stream-settled'
import { useShortcutSection } from '@/components/shortcuts/ShortcutsContext'
import { useSingleKeyShortcutsEnabled } from '@/components/shortcuts/SingleKeyShortcuts'
import { isCharacterKey, shouldIgnoreShortcutKey } from '@/lib/shortcuts/single-key'
import { useCallback, useEffect, useMemo, useRef, useState, useTransition } from 'react'
import { cn } from '@/lib/utils'
import { TAP_MD } from '@/lib/ui/tap-target'
import { useSearchParams } from 'next/navigation'
import { useToday } from '@/lib/datetime/today-context'
import { addDaysPHT } from '@/lib/datetime/pht'
import { useUrlParams } from '@/lib/use-url-params'
import type { SerializedFilter } from '@/components/admin/queue-page/bulk-selection'
import type { DetachmentStatus } from '@/types/master-lists'
import { toPinRecord, markerShapeForStatus, type MapRow, type PinRecord } from './pin-record'
import type { LensPin, WorkforceBucket, WorkforceCounts } from '@/lib/map-lenses/types'
import type { DetachmentClipboardInput } from '../detachment-clipboard'
import { getDetachmentMapPins, getDetachmentDrawerProps } from './map-actions'
import type { MapPinResult } from './map-actions'
import {
  CACHE_TTL_MS, clearPinCache, dependsOnMySites, getPinCache, invalidateMySitesEntries, pinCacheEpoch, setPinCache,
} from './pin-cache'
import { onPinsChanged } from '@/lib/dashboard/pins-event'
import { getWorkforceLensPins, getWorkforceHistoricalPins, type WorkforceLensResult, type WorkforceHistoryResult } from './workforce-actions'
import { exportWorkforceCsv } from './workforce-export'
import { WorkforceViewContext } from './workforce-context'
import { WorkforceSiteDrawer } from './WorkforceSiteDrawer'
import { getExperienceLensPins, type ExperienceLensResult } from './experience-actions'
import { getTravelGradeLensPins, type TravelGradeLensResult } from './travel-grade-actions'
import { refreshCoverageHealthAction } from './coverage-health-action'
import { parseDetachmentFilterFromParams } from '@/lib/detachments/filter'
import DetachmentMap from './DetachmentMap'
import { makeCoverageRuntime, workforceRuntime, troubleRuntime, experienceRuntime, travelGradeRuntime } from './lens-runtime'
import { CriticallyShortBar, type CriticallyShortSite } from './CriticallyShortBar'
import { exportCriticallyShortCsv } from './critically-short-export'
import { coverageRowToPin } from './coverage-lens'
import { WorkforceLegend } from './workforce-lens'
import { ExperienceLegend } from './experience-lens'
import { TravelGradeLegend } from './travel-grade-lens'
import { TroubleLegend, TroubleViewContext } from './trouble-lens'
import { LensSwitcher } from './LensSwitcher'
import { WorkforceChips } from './WorkforceChips'
import { TroubleControls } from './TroubleControls'
import { TroubleTopSites } from './TroubleTopSites'
import { WORKFORCE_BUCKETS } from '@/lib/map-lenses/buckets'
import { LENS_DESCRIPTORS, type LensKey } from './lens-registry'
import { readStoredLens, writeStoredLens } from './lens-storage'
import { captureFilters } from '@/lib/queue-views/filter-params'
import DetachmentCommandDrawer from '../DetachmentCommandDrawer'
import { MapSummaryStrip } from './MapSummaryStrip'
import { HeatControls } from './HeatControls'
import { HeatTopSites } from './HeatTopSites'
import { loadHeatMetric } from './heat-actions'
import { loadOpsTroubleEvents } from './trouble-actions'
import { exportHeatTopSitesCsv } from './heat-export'
import {
  metricRequiresRange, accessibleHeatMetrics, topSitesByMetric,
  coverageGapValueMap, heatMetricDef, type HeatMetricKey,
} from '@/lib/map-lenses/heat'
import { readStoredDisplayMode, writeStoredDisplayMode, readStoredHeatMetric, writeStoredHeatMetric, type DisplayMode } from './heat-storage'
import { MapBottomSheet } from './MapBottomSheet'
import { useIsMobile } from '@/lib/use-is-mobile'
import {
  troubleStepKeys, eventsInWindow, aggregateTroubleSites, topTroubleSites,
  troubleSiteTrend, bubbleRadius, permittedCategories,
} from '@/lib/trouble/aggregate'
import {
  CATEGORY_WEIGHTS_DEFAULT, CATEGORY_COLORS,
  type TroubleAccess, type TroubleCategory, type TroubleEvent,
  type TroubleMode, type TroubleStepUnit, type TroubleSite,
} from '@/lib/trouble/types'
import { formatPhtDateTime } from '@/lib/datetime/pht-datetime'

// The module-level pin cache (Table↔Map toggle, pin-change invalidation, the
// epoch guard against older requests repopulating it) lives in ./pin-cache.

const ALL_LENSES = LENS_DESCRIPTORS.map((l) => ({ key: l.key, label: l.label }))
const EMPTY_TOTALS: WorkforceCounts = { deployed: 0, tempOut: 0, permOut: 0, rtb: 0 }

export function DetachmentMapView({
  serializedFilter, canEdit, canRoster = false, canFileMovement = false, accessibleLenses = ALL_LENSES, heatSections = ['clients'],
  troubleAccess: troubleAccessProp = { deployment: false, manhour: false, discipline: false }, pageData,
}: {
  serializedFilter: SerializedFilter
  canEdit: boolean
  /** Whether this admin may access the Roster Builder (deployment section). Gates
   *  the per-pin "Staff this site" link and the CriticallyShortBar roster worklist. */
  canRoster?: boolean
  /** Deployment EDIT — passed to the command drawer (File movement + request-modal lock). */
  canFileMovement?: boolean
  // Server-computed (Task B6): the lenses this admin may see. Defaults to all so
  // the loader's own RBAC denial is the backstop until the page threads the prop.
  accessibleLenses?: { key: LensKey; label: string }[]
  /** RBAC sections this admin may view — gates the heat metric picker (Map PR8). */
  heatSections?: string[]
  /** Server-computed per-section RBAC for the trouble lens chip gating (E7). */
  troubleAccess?: TroubleAccess
  /** The server page's data (props from the RSC payload). Only its IDENTITY is read: a new one means a server refresh landed. */
  pageData?: unknown
}) {
  // Server-computed (app/dashboard/layout.tsx) — never Date.now() at render
  // here, this is a 'use client' file (React hydration #418).
  const today = useToday()
  const [rows, setRows] = useState<MapRow[] | null>(null)
  const [terminatedCount, setTerminatedCount] = useState(0)
  const [coverageComputedAt, setCoverageComputedAt] = useState<string | null>(null)
  const [coverageDriftingIds, setCoverageDriftingIds] = useState<string[]>([])
  const [coverageDataGapIds, setCoverageDataGapIds] = useState<string[]>([])
  const [err, setErr] = useState(false)         // hard error — nothing on screen to keep
  const [softErr, setSoftErr] = useState(false) // refetch failed — stale pins still shown
  const [fetching, setFetching] = useState(false)
  const [reloadTick, setReloadTick] = useState(0)
  // Bumped by a pin change under a My-Sites filter. The Workforce / Experience /
  // Travel lenses each load their OWN filtered set (the pinned ids are resolved
  // server-side in every one of them), so reloadTick — which only drives the
  // coverage fetch above — cannot refresh them.
  const [pinsTick, setPinsTick] = useState(0)
  // Whether ANY rows are on screen (possibly a previous filter's, kept stale) —
  // lets the catch below pick hard-vs-soft error without effect deps on `rows`.
  const hasRowsRef = useRef(false)
  const key = JSON.stringify(serializedFilter)

  useEffect(() => {
    let alive = true
    const apply = (r: MapPinResult) => {
      hasRowsRef.current = true
      setRows(r.rows); setTerminatedCount(r.terminatedCount); setCoverageComputedAt(r.coverageComputedAt)
      setCoverageDriftingIds(r.driftingIds)
      setCoverageDataGapIds(r.dataGapIds)
    }
    const cached = getPinCache(key)
    if (cached) {
      // Instant paint (Table↔Map toggle, revisited filters).
      apply(cached.result)
      setErr(false); setSoftErr(false)
      // Fresh — skip the refetch entirely. Also clear `fetching`: a previous
      // key's in-flight fetch clears it only under its own `alive` guard, so a
      // quick flip back to a cached filter would otherwise strand the overlay.
      if (Date.now() - cached.at < CACHE_TTL_MS) { setFetching(false); return }
    }
    // Keep-stale: whatever pins are on screen stay (dimmed under the overlay)
    // while the new rows load — never blank back to "Loading map…".
    setFetching(true); setSoftErr(false)
    // Captured BEFORE the request: if the cache is invalidated while it is in
    // flight (a pin change, Refresh coverage) its result must not be written
    // back — it was read before the change.
    const epoch = pinCacheEpoch()
    // Not before the page has finished streaming in (lib/ui/stream-settled.ts).
    whenStreamSettled()
      .then(() => (alive ? getDetachmentMapPins(serializedFilter) : null))
      .then((res) => {
        if (!res) return
        setPinCache(key, res, epoch)
        if (alive) { apply(res); setErr(false) }
      })
      .catch(() => {
        if (!alive) return
        if (hasRowsRef.current) setSoftErr(true)
        else setErr(true)
      })
      .finally(() => { if (alive) setFetching(false) })
    return () => { alive = false }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, reloadTick]) // re-fetch whenever the filters change (key is the serialized filter)

  // A server refresh landed (whoever ran it: a rejected re-geocode leaves one owed, and the next action or the layout's settler settles it WITHOUT
  // the drawer's onGeocoded): the cached pins may predate a write the refresh covers, so drop them and reload. The first render is not a refresh.
  const seenPageData = useRef(pageData)
  useEffect(() => {
    if (seenPageData.current === pageData) return
    seenPageData.current = pageData
    clearPinCache()
    setReloadTick((t) => t + 1)
  }, [pageData])

  // A pin changed (star on a detachment page, the Cmd-K palette's unpin): the
  // cached My-Sites rows are wrong. Drop them and, if the map is currently
  // showing a My-Sites filter, refetch. A change while this view was UNMOUNTED
  // is caught by getPinCache's version check on the next read.
  useEffect(
    () => onPinsChanged(() => {
      invalidateMySitesEntries()
      if (dependsOnMySites(key)) {
        setReloadTick((t) => t + 1)
        setPinsTick((t) => t + 1)
      }
    }),
    [key],
  )

  const [isRefreshing, startRefresh] = useTransition()
  const onRefreshCoverage = useCallback(() => {
    startRefresh(async () => {
      const res = await refreshCoverageHealthAction()
      if (!('error' in res)) {
        clearPinCache() // every cached filter's health/computed_at is now stale
        setReloadTick((t) => t + 1)
      }
    })
  }, [])

  // URL-driven status filter (for summary-strip buttons)
  const searchParams = useSearchParams()
  const { writeParams } = useUrlParams()

  // Per-filter viewport memory (item 7). The active saved view IS the filter
  // querystring (no ?view=<id> exists; SavedViews derives it via captureFilters),
  // so keying the stored viewport on it makes each view remember its camera.
  // Strip ?lens= first: the lens is orthogonal (persisted separately via
  // lens-storage), so a coverage↔workforce switch on the same filter must share
  // one camera — and a ?lens= deep-link must key the same as a direct nav.
  const viewportKey = useMemo(() => {
    const sp = new URLSearchParams(searchParams?.toString() ?? '')
    sp.delete('lens')
    return captureFilters(sp)
  }, [searchParams])

  const setStatusInUrl = useCallback(
    (s: 'operational' | 'single_post') => {
      writeParams((sp) => {
        sp.set('status', s)
        // clear per-status page params (mirrors DetachmentSecondaryFilters.setParam)
        for (const k of ['operational_page', 'single_post_page', 'terminated_page']) sp.delete(k)
      })
    },
    [writeParams],
  )

  // Critically-short / short chips filter the map in place to the same
  // "Understaffed today" preset the masterlist uses (on_duty < authorized →
  // amber ∪ red). The map loader already honours ?preset=understaffed via
  // resolveAndApplyPreset, so this just drives the shared URL param — pins never
  // drift from the table's understaffed view.
  const setUnderstaffedPreset = useCallback(() => {
    writeParams((sp) => {
      sp.set('preset', 'understaffed')
      for (const k of ['operational_page', 'single_post_page', 'terminated_page']) sp.delete(k)
    })
  }, [writeParams])

  // Red chip → critically-short-only (?preset=critically_short). Mirrors
  // setUnderstaffedPreset; the map loader honours it via resolveAndApplyPreset.
  const setCriticallyShortPreset = useCallback(() => {
    writeParams((sp) => {
      sp.set('preset', 'critically_short')
      for (const k of ['operational_page', 'single_post_page', 'terminated_page']) sp.delete(k)
    })
  }, [writeParams])

  // Amber drift chip → drifting-only (?preset=drifting). Mirrors setCriticallyShortPreset.
  // The pin fade logic below handles client-side filtering (no server preset for this value
  // since drift is computed post-fetch by driftingIdsForRows).
  const setDriftingPreset = useCallback(() => {
    writeParams((sp) => {
      sp.set('preset', 'drifting')
      for (const k of ['operational_page', 'single_post_page', 'terminated_page']) sp.delete(k)
    })
  }, [writeParams])

  // Amber data-gap chip → data-gap-only (?preset=data_gap). Mirrors setDriftingPreset.
  // Client-side fade only — data gap is computed post-fetch by dataGapIdsForRows.
  const setDataGapPreset = useCallback(() => {
    writeParams((sp) => {
      sp.set('preset', 'data_gap')
      for (const k of ['operational_page', 'single_post_page', 'terminated_page']) sp.delete(k)
    })
  }, [writeParams])

  // ── Lens state (coverage ↔ workforce) ──────────────────────────────────
  const lensKeys = useMemo(() => new Set(accessibleLenses.map((l) => l.key)), [accessibleLenses])
  const [lens, setLens] = useState<LensKey>(() => {
    const stored = readStoredLens()
    return stored && accessibleLenses.some((l) => l.key === stored) ? stored : 'coverage'
  })
  // Clamp to an accessible lens (defense-in-depth alongside the server gate).
  const activeLens: LensKey = lensKeys.has(lens) ? lens : (accessibleLenses[0]?.key ?? 'coverage')
  const isWorkforce = activeLens === 'workforce'
  const isTrouble = activeLens === 'trouble'
  const isExperience = activeLens === 'experience'
  const isTravel = activeLens === 'travel'

  // ── Trouble lens state ──────────────────────────────────────────────────
  const [troubleData, setTroubleData] = useState<{ events: TroubleEvent[]; access: TroubleAccess } | null>(null)
  const [troubleLoading, setTroubleLoading] = useState(false)
  const [troubleMode, setTroubleMode] = useState<TroubleMode>('window')
  const [troubleUnit, setTroubleUnit] = useState<TroubleStepUnit>('month')
  const [troubleStep, setTroubleStep] = useState(0)
  const [troublePlaying, setTroublePlaying] = useState(false)
  const [troubleWeighted, setTroubleWeighted] = useState(false)
  const [troubleResolved, setTroubleResolved] = useState<'all' | 'unresolved'>('all')
  // Seed from the server-threaded access prop so chips render immediately
  const [troubleCats, setTroubleCats] = useState<Set<TroubleCategory>>(
    () => new Set(permittedCategories(troubleAccessProp)),
  )

  // ── Heat display mode (coverage lens only) ──────────────────────────────
  const accessibleMetrics = useMemo(() => accessibleHeatMetrics((s) => heatSections.includes(s)), [heatSections])
  const [displayMode, setDisplayMode] = useState<DisplayMode>(readStoredDisplayMode)
  const [heatMetric, setHeatMetric] = useState<HeatMetricKey>(() => {
    const m = readStoredHeatMetric()
    return accessibleMetrics.some((x) => x.key === m) ? m : 'density'
  })
  // Server-computed `today` (useToday()) closed over here — no clock read.
  const [heatRange, setHeatRange] = useState<{ start: string; end: string }>(() => ({
    start: addDaysPHT(today, -30),
    end: today,
  }))
  const [heatValueById, setHeatValueById] = useState<Record<string, number>>({})
  const [heatAsOf, setHeatAsOf] = useState<string | null>(null)
  const [heatLoading, setHeatLoading] = useState(false)
  const [exportingHeat, setExportingHeat] = useState(false)

  const isMobile = useIsMobile()
  const [toolsOpen, setToolsOpen] = useState(false)

  // ── Experience lens state (light — no drawer/history/CSV, unlike workforce) ──
  const [exp, setExp] = useState<ExperienceLensResult | null>(null)
  const [expLoading, setExpLoading] = useState(false)
  const [expErr, setExpErr] = useState(false)
  const [expRetryTick, setExpRetryTick] = useState(0)

  // ── Travel-grade lens state (light — no drawer/history/CSV, mirrors experience) ──
  const [tg, setTg] = useState<TravelGradeLensResult | null>(null)
  const [tgLoading, setTgLoading] = useState(false)
  const [tgErr, setTgErr] = useState(false)
  const [tgRetryTick, setTgRetryTick] = useState(0)

  const [wf, setWf] = useState<WorkforceLensResult | null>(null)
  const [wfSelected, setWfSelected] = useState<Set<WorkforceBucket>>(new Set())
  const [wfLoading, setWfLoading] = useState(false)
  const [wfErr, setWfErr] = useState(false)
  const [wfRetryTick, setWfRetryTick] = useState(0)
  const [wfMode, setWfMode] = useState<'live' | 'range'>('live')
  // Default historical range = last 30 days, clamped to the start of movement
  // history (today→today would show almost nothing — correction #6).
  // Server-computed `today` (useToday()) closed over here — no clock read.
  const [wfRange, setWfRange] = useState<{ start: string; end: string }>(() => {
    const start30 = addDaysPHT(today, -30)
    return { start: start30 < '2026-04-26' ? '2026-04-26' : start30, end: today }
  })
  // E4: perm-out recency window (default 180 days)
  const [permWindowDays, setPermWindowDays] = useState(180)
  // E6: borrowed-at-host toggle
  const [borrowedAtHost, setBorrowedAtHost] = useState(false)
  // E5: stale RTB focus toggle
  const [staleFocus, setStaleFocus] = useState(false)
  // F1: workforce site drawer (desktop)
  const [wfDrawerPin, setWfDrawerPin] = useState<LensPin | null>(null)
  // F2: CSV export (workforce)
  const [exporting, setExporting] = useState(false)
  const onExport = useCallback(async () => {
    if (exporting) return
    setExporting(true)
    try {
      const result = await exportWorkforceCsv(
        serializedFilter,
        wfMode,
        wfMode === 'range' ? wfRange : undefined,
        { permWindowDays, borrowedAtHost },
      )
      if ('error' in result) return
      // csv-ok: downloads a server-action-produced CSV (already escaped via escapeCsvCell in workforce-export.ts); no inline CSV build here
      const blob = new Blob([result.csv], { type: 'text/csv;charset=utf-8' })
      const url = URL.createObjectURL(blob)
      const a = document.createElement('a')
      a.href = url
      a.download = result.filename
      document.body.appendChild(a)
      a.click()
      document.body.removeChild(a)
      URL.revokeObjectURL(url)
    } finally {
      setExporting(false)
    }
  }, [exporting, serializedFilter, wfMode, wfRange, permWindowDays, borrowedAtHost])

  // f3: CSV export (critically-short coverage sites)
  const [exportingCS, setExportingCS] = useState(false)
  const onExportCriticallyShort = useCallback(async () => {
    if (exportingCS) return
    setExportingCS(true)
    try {
      const result = await exportCriticallyShortCsv(serializedFilter)
      if ('error' in result) return
      // csv-ok: downloads a server-action-produced CSV (already escaped via escapeCsvCell in critically-short-export.ts); no inline CSV build here
      const blob = new Blob([result.csv], { type: 'text/csv;charset=utf-8' })
      const url = URL.createObjectURL(blob)
      const a = document.createElement('a')
      a.href = url
      a.download = result.filename
      document.body.appendChild(a)
      a.click()
      document.body.removeChild(a)
      URL.revokeObjectURL(url)
    } finally {
      setExportingCS(false)
    }
  }, [exportingCS, serializedFilter])

  // Lazy-load workforce data on first switch to the workforce lens (+ on filter /
  // mode / range change while active). Coverage stays as fast as before.
  useEffect(() => {
    if (activeLens !== 'workforce') return
    let alive = true
    setWfLoading(true); setWfErr(false)
    // Not before the page has finished streaming in (lib/ui/stream-settled.ts).
    whenStreamSettled()
      .then(() => {
        if (!alive) return null
        return wfMode === 'live'
          ? getWorkforceLensPins(serializedFilter, { permWindowDays, borrowedAtHost })
          : getWorkforceHistoricalPins(serializedFilter, wfRange.start, wfRange.end)
      })
      .then((res) => { if (alive && res) setWf(res) })
      .catch(() => { if (alive) setWfErr(true) })
      .finally(() => { if (alive) setWfLoading(false) })
    return () => { alive = false }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeLens, key, wfMode, wfRange.start, wfRange.end, wfRetryTick, pinsTick, permWindowDays, borrowedAtHost])

  // Lazy-load experience data on first switch to the experience lens (+ on filter
  // change while active). Mirrors the workforce effect above, minus the mode/range
  // deps (experience has no historical view).
  useEffect(() => {
    if (activeLens !== 'experience') return
    let alive = true
    setExpLoading(true); setExpErr(false)
    // Not before the page has finished streaming in (lib/ui/stream-settled.ts).
    whenStreamSettled()
      .then(() => (alive ? getExperienceLensPins(serializedFilter) : null))
      .then((res) => { if (alive && res) setExp(res) })
      .catch(() => { if (alive) setExpErr(true) })
      .finally(() => { if (alive) setExpLoading(false) })
    return () => { alive = false }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeLens, key, expRetryTick, pinsTick])

  // Lazy-load travel-grade data on first switch to the travel lens (+ on filter
  // change while active). Mirrors the experience effect above.
  useEffect(() => {
    if (activeLens !== 'travel') return
    let alive = true
    setTgLoading(true); setTgErr(false)
    // Not before the page has finished streaming in (lib/ui/stream-settled.ts).
    whenStreamSettled()
      .then(() => (alive ? getTravelGradeLensPins(serializedFilter) : null))
      .then((res) => { if (alive && res) setTg(res) })
      .catch(() => { if (alive) setTgErr(true) })
      .finally(() => { if (alive) setTgLoading(false) })
    return () => { alive = false }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeLens, key, tgRetryTick, pinsTick])

  // Lazy-load trouble data once on first switch to the trouble lens. The reader
  // takes no filter (it loads all events globally); filtering to the current map
  // happens client-side via the pin index, so this runs a single time.
  useEffect(() => {
    if (activeLens !== 'trouble') return
    if (troubleData) return // already loaded
    let alive = true
    setTroubleLoading(true)
    // Not before the page has finished streaming in (lib/ui/stream-settled.ts).
    whenStreamSettled()
      .then(() => (alive ? loadOpsTroubleEvents() : null))
      .then((res) => {
        if (!alive || !res) return
        setTroubleData(res)
        // Re-seed cats from the authoritative server-action access (may differ if
        // prop was a conservative default). Preserve any user-changes already made.
        setTroubleCats((prev) => {
          const permitted = permittedCategories(res.access)
          // If still equal to the initial prop-seeded set, switch to the definitive
          // access-based set. Otherwise respect what the user toggled.
          const propPermitted = permittedCategories(troubleAccessProp)
          const prevArr = [...prev].sort().join(',')
          const propArr = [...propPermitted].sort().join(',')
          return prevArr === propArr ? new Set(permitted) : prev
        })
      })
      .catch(() => { /* no visual error — just no data */ })
      .finally(() => { if (alive) setTroubleLoading(false) })
    return () => { alive = false }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeLens])

  // Heat data: coverage_gap is computed locally from rows; the rest hit loadHeatMetric.
  useEffect(() => {
    if (isWorkforce || isTrouble || isExperience || isTravel || displayMode !== 'heat') return
    if (heatMetric === 'coverage_gap') {
      setHeatValueById(coverageGapValueMap((rows ?? []).map((r) => ({ id: r.id, authorized: r.authorized, on_duty: r.on_duty, health: r.health }))))
      setHeatAsOf(coverageComputedAt)
      return
    }
    let alive = true
    setHeatLoading(true)
    // Not before the page has finished streaming in (lib/ui/stream-settled.ts).
    whenStreamSettled()
      .then(() => (alive ? loadHeatMetric(heatMetric, metricRequiresRange(heatMetric) ? heatRange : undefined) : null))
      .then((res) => { if (alive && res && !('error' in res)) { setHeatValueById(res.valueById); setHeatAsOf(res.asOf) } })
      .finally(() => { if (alive) setHeatLoading(false) })
    return () => { alive = false }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isWorkforce, isTrouble, displayMode, heatMetric, heatRange.start, heatRange.end, rows, coverageComputedAt])

  // Keyboard: H toggles Heat (coverage lens only); ignored while typing or with a
  // modifier held, and off with single-key shortcuts off (H is a character key).
  const singleKey = useSingleKeyShortcutsEnabled()
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (shouldIgnoreShortcutKey(e, { ignoreMenus: false, ignoreModals: false, ignoreDefaultPrevented: false })) return
      if (!singleKey && isCharacterKey(e.key)) return
      if ((e.key === 'h' || e.key === 'H') && !isWorkforce && !isTrouble && !isExperience && !isTravel) {
        setDisplayMode((m) => { const next = m === 'heat' ? 'pins' : 'heat'; writeStoredDisplayMode(next); return next })
      }
    }
    document.addEventListener('keydown', onKey)
    return () => document.removeEventListener('keydown', onKey)
  }, [isWorkforce, isTrouble, isExperience, isTravel, singleKey])

  useShortcutSection(
    !isWorkforce && !isTrouble && !isExperience && !isTravel
      ? { title: 'Map', order: 11, items: [{ keys: ['H'], label: 'Switch between pins and the coverage heat map' }] }
      : null,
  )

  const applyPreset = useCallback((p: 'deployment' | 'discipline') => {
    setWfSelected(p === 'deployment' ? new Set(['deployed', 'tempOut']) : new Set(['rtb', 'permOut']))
  }, [])

  // Deep-link: preselect lens + preset on first mount.
  const deepLinkApplied = useRef(false)
  useEffect(() => {
    if (deepLinkApplied.current) return
    deepLinkApplied.current = true
    const urlLens = searchParams.get('lens')
    const urlPreset = searchParams.get('preset')
    if (urlLens === 'workforce' && lensKeys.has('workforce')) setLens('workforce')
    if (urlLens === 'trouble' && lensKeys.has('trouble')) setLens('trouble')
    if (urlLens === 'experience' && lensKeys.has('experience')) setLens('experience')
    if (urlLens === 'travel' && lensKeys.has('travel')) setLens('travel')
    if (urlPreset === 'discipline') setWfSelected(new Set<WorkforceBucket>(['rtb', 'permOut']))
    else if (urlPreset === 'deployment') setWfSelected(new Set<WorkforceBucket>(['deployed', 'tempOut']))
    // Heat deep-link (?display=heat&metric=…&from=YYYY-MM-DD&to=YYYY-MM-DD), Map PR8 §4.1.
    // metric is CLAMPED to the RBAC-accessible set so a ?metric=discipline link from a
    // clients-only admin is ignored (the server action re-checks regardless).
    if (searchParams.get('display') === 'heat') { setDisplayMode('heat'); writeStoredDisplayMode('heat') }
    const urlMetric = searchParams.get('metric')
    if (urlMetric && accessibleMetrics.some((m) => m.key === urlMetric)) {
      setHeatMetric(urlMetric as HeatMetricKey)
      writeStoredHeatMetric(urlMetric as HeatMetricKey)
    }
    const urlFrom = searchParams.get('from')
    const urlTo = searchParams.get('to')
    if (urlFrom && urlTo && /^\d{4}-\d{2}-\d{2}$/.test(urlFrom) && /^\d{4}-\d{2}-\d{2}$/.test(urlTo)) {
      setHeatRange({ start: urlFrom, end: urlTo })
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  // Deep-link: open the focused site's drawer once workforce pins have loaded.
  const focusApplied = useRef(false)
  const focusId = searchParams.get('focus')
  useEffect(() => {
    if (focusApplied.current || !focusId || !wf) return
    const pin = wf.pins.find((p) => p.id === focusId)
    if (pin) { setWfDrawerPin(pin); focusApplied.current = true }
  }, [focusId, wf])

  const toggleBucket = useCallback((b: WorkforceBucket) => {
    setWfSelected((prev) => {
      const next = new Set(prev)
      if (next.has(b)) next.delete(b)
      else next.add(b)
      return next
    })
  }, [])

  // Drifting preset: derive early (from searchParams, not parsedFilter which is declared
  // later) so it can be consumed in the useMemos below without a forward-reference error.
  const isDriftingPreset = searchParams.get('preset') === 'drifting'
  // Data-gap preset: same early derivation so useMemos below can consume it.
  const isDataGapPreset = searchParams.get('preset') === 'data_gap'

  // Drift sets: rebuild on each fetch so pin.drift is always in sync with loader data.
  const coverageDriftSet = useMemo(() => new Set(coverageDriftingIds), [coverageDriftingIds])
  const wfDriftSet = useMemo(() => new Set(wf?.driftingIds ?? []), [wf])
  // Data-gap set: rebuild on each fetch so pin.hasDataGap is always in sync with loader data.
  const dataGapSet = useMemo(() => new Set(coverageDataGapIds), [coverageDataGapIds])

  // Coverage pins for the coverage lens + a fast id→row lookup for the command drawer.
  const pins = useMemo(
    () => (rows ?? []).map(coverageRowToPin).filter((p): p is LensPin => p !== null).map((p) => ({ ...p, drift: coverageDriftSet.has(p.id), hasDataGap: dataGapSet.has(p.id) })),
    [rows, coverageDriftSet, dataGapSet],
  )
  const rowById = useMemo(() => new Map((rows ?? []).map((r) => [r.id, r])), [rows])

  // Workforce pins: badge/fade the selected buckets (pure, client-side). Empty
  // selection = neutral (dominant-bucket fill + cluster donuts).
  // staleFocus takes precedence: when active, fades all non-stale pins and badges
  // each stale pin with its stale-RTB count in red.
  const workforcePins = useMemo(() => {
    if (!wf) return []
    if (staleFocus) {
      return wf.pins.map((p) => {
        const isStale = !!p.staleRtb && p.staleRtb > 0
        return {
          ...p,
          drift: wfDriftSet.has(p.id),
          faded: !isStale,
          badge: isStale ? { count: p.staleRtb!, color: '#dc2626' } : null,
        }
      })
    }
    if (wfSelected.size === 0) return wf.pins.map((p) => ({ ...p, drift: wfDriftSet.has(p.id) }))
    return wf.pins.map((p) => {
      let sum = 0
      let domColor = '#64748b'
      let domCount = -1
      for (const s of p.composition) {
        if (!wfSelected.has(s.key as WorkforceBucket)) continue
        sum += s.count
        if (s.count > domCount) { domCount = s.count; domColor = s.color }
      }
      return { ...p, drift: wfDriftSet.has(p.id), badge: sum > 0 ? { count: sum, color: domColor } : null, faded: sum === 0 }
    })
  }, [wf, wfSelected, staleFocus, wfDriftSet])

  // ── Trouble aggregation pipeline (mirrors ShowcaseApp ~161-207) ──────────

  // Build a TroublePinIndex from the coverage pins (already resolved from rows).
  const troublePinIndex = useMemo(() => {
    const m = new Map<string, { name: string; lat: number; lng: number }>()
    for (const p of pins) m.set(p.id, { name: p.name, lat: p.lat, lng: p.lng })
    return m
  }, [pins])

  const troubleEvents = troubleData?.events ?? []
  const troubleAccessResolved = troubleData?.access ?? troubleAccessProp

  // Filter events by selected categories + the unresolved-critical filter.
  const troubleFiltered = useMemo(() => troubleEvents.filter((e) => {
    if (!troubleCats.has(e.category)) return false
    if (troubleResolved === 'unresolved' && e.category === 'critical' && e.resolved === true) return false
    return true
  }), [troubleEvents, troubleCats, troubleResolved])

  const troubleSteps = useMemo(() => {
    return troubleStepKeys(troubleEvents, today, troubleUnit)
  }, [troubleEvents, today, troubleUnit])

  // Clamp the step index when the unit (and therefore step count) changes.
  useEffect(() => {
    setTroubleStep((i) => Math.min(i, Math.max(0, troubleSteps.length - 1)))
  }, [troubleSteps.length])

  const troubleWeights = useMemo(
    () => troubleWeighted
      ? CATEGORY_WEIGHTS_DEFAULT
      : { critical: 1, biometric: 1, discipline: 1, awol_unverified: 1, awol: 1, awol_notice_sent: 1 },
    [troubleWeighted],
  )

  const troubleWindowEvents = useMemo(
    () => eventsInWindow(troubleFiltered, {
      mode: troubleMode,
      stepKey: troubleSteps[troubleStep] ?? troubleSteps[troubleSteps.length - 1] ?? '',
      unit: troubleUnit,
    }),
    [troubleFiltered, troubleMode, troubleSteps, troubleStep, troubleUnit],
  )

  const { sites: troubleSites, unmappedCount: troubleUnmappedCount } = useMemo(
    () => aggregateTroubleSites(troubleWindowEvents, troublePinIndex, troubleWeights),
    [troubleWindowEvents, troublePinIndex, troubleWeights],
  )

  const troubleTop = useMemo(() => topTroubleSites(troubleSites, 8), [troubleSites])

  const troubleTrends = useMemo(() => {
    const m = new Map<string, number[]>()
    for (const s of troubleTop) {
      m.set(s.detachmentId, troubleSiteTrend(troubleFiltered, s.detachmentId, troubleSteps, troubleUnit))
    }
    return m
  }, [troubleTop, troubleFiltered, troubleSteps, troubleUnit])

  // Per-category counts for the chips (whole dataset, not window-scoped).
  const troubleCounts = useMemo(() => {
    const c = { critical: 0, biometric: 0, discipline: 0, awol_unverified: 0, awol: 0, awol_notice_sent: 0 } as Record<TroubleCategory, number>
    for (const e of troubleEvents) c[e.category]++
    return c
  }, [troubleEvents])

  // Build LensPin[] from TroubleSite[] for DetachmentMap.
  const troublePins = useMemo((): LensPin[] => {
    const maxTotal = Math.max(0, ...troubleSites.map((s) => s.total))
    return troubleSites.map((s): LensPin => ({
      id: s.detachmentId,
      name: s.name,
      lat: s.lat,
      lng: s.lng,
      shape: 'teardrop',
      status: 'operational',
      approximate: false,
      precision: null,
      source: null,
      fillColor: CATEGORY_COLORS[s.dominant],
      composition: [{ key: s.dominant, color: CATEGORY_COLORS[s.dominant], count: s.rawTotal }],
      badge: s.rawTotal > 0 ? { count: s.rawTotal, color: CATEGORY_COLORS[s.dominant] } : null,
      faded: false,
      popup: {
        title: s.name,
        subtitle: `${s.rawTotal} event${s.rawTotal !== 1 ? 's' : ''}`,
        rows: [],
        approximate: false,
      },
      bubble: {
        radius: bubbleRadius(s.total, maxTotal),
        color: CATEGORY_COLORS[s.dominant],
        rawTotal: s.rawTotal,
      },
    }))
  }, [troubleSites])

  // `siteById` for the TroubleViewContext (popup body reads full site data).
  const troubleSiteById = useMemo(
    () => new Map(troubleSites.map((s) => [s.detachmentId, s])),
    [troubleSites],
  )

  // Play loop: advance one step every 700ms; auto-stop at the last step.
  useEffect(() => {
    if (!isTrouble || !troublePlaying) return
    const t = setInterval(() => {
      setTroubleStep((i) => {
        if (i + 1 >= troubleSteps.length) { setTroublePlaying(false); return i }
        return i + 1
      })
    }, 700)
    return () => clearInterval(t)
  }, [isTrouble, troublePlaying, troubleSteps.length])

  // ── End trouble aggregation ───────────────────────────────────────────────

  const coverageRt = useMemo(() => makeCoverageRuntime(canRoster), [canRoster])
  const activeRuntime = isTrouble ? troubleRuntime : isWorkforce ? workforceRuntime : isExperience ? experienceRuntime : isTravel ? travelGradeRuntime : coverageRt
  // ?preset=drifting / ?preset=data_gap: fade non-matching pins on the active lens,
  // mirroring how critically_short / understaffed fades non-matching pins. Applied
  // client-side since drift/hasDataGap are computed post-fetch.
  const coveragePinsForDisplay = useMemo(
    () => isDriftingPreset ? pins.map((p) => ({ ...p, faded: !p.drift }))
        : isDataGapPreset ? pins.map((p) => ({ ...p, faded: !p.hasDataGap }))
        : pins,
    [pins, isDriftingPreset, isDataGapPreset],
  )
  const workforcePinsForDisplay = useMemo(
    () => isDriftingPreset ? workforcePins.map((p) => ({ ...p, faded: !p.drift })) : workforcePins,
    [workforcePins, isDriftingPreset],
  )
  // Trouble bubbles are pre-aggregated and don't participate in the drifting fade.
  // Experience pins likewise aren't drift/data-gap aware (server already computed
  // the final fillColor) — rendered as-is, same as workforce/trouble in that regard.
  const activePins = isTrouble ? troublePins : isWorkforce ? workforcePinsForDisplay : isExperience ? (exp?.pins ?? []) : isTravel ? (tg?.pins ?? []) : coveragePinsForDisplay
  // Safe remount key (plan correction #3): include the selection so per-marker
  // badge/fade always rebuilds on toggle. Owner may drop the selection segment
  // after browser smoke if react-leaflet updates marker icons without a re-cluster.
  // Include permWindowDays + borrowedAtHost: the latter redistributes guards across
  // sites WITHOUT changing bucket totals, so countsVersion alone wouldn't change and
  // the cluster group wouldn't remount to pick up the new per-site pins.
  // Include isDriftingPreset: switching to/from drifting preset fades non-drifting pins
  // (different faded value per pin) → the cluster group must remount to rebuild icons.
  const activeRemount = isTrouble
    ? `trouble:${troubleStep}:${troubleWeighted ? 'w' : ''}:${[...troubleCats].sort().join(',')}`
    : isWorkforce
    ? `${wf?.countsVersion ?? 'wf'}|${[...wfSelected].sort().join(',')}|${wfMode}|${staleFocus ? 's' : ''}|${permWindowDays}|${borrowedAtHost ? 'b' : ''}|${isDriftingPreset ? 'dp' : ''}`
    : isExperience
    ? `experience:${key}:${exp?.pins.length ?? 0}`
    : isTravel
    ? `travel:${key}:${tg?.pins.length ?? 0}`
    : `${coverageComputedAt}|${isDriftingPreset ? 'dp' : ''}|${isDataGapPreset ? 'dg' : ''}|${coverageDriftingIds.length}|${coverageDataGapIds.length}`

  // drawer state
  const [drawerOpen, setDrawerOpen] = useState(false)
  const [active, setActive] = useState<PinRecord | null>(null)
  const [drawer, setDrawer] = useState<{ clipboard: DetachmentClipboardInput; rosterClusterIds: string[] } | null>(null)
  const triggerRef = useRef<HTMLButtonElement>(null)
  const reqRef = useRef(0)

  // Guard against a rapid pin switch (click A then B before A resolves) landing
  // A's clipboard/roster on B's drawer — only the latest request may set state.
  const openDrawer = useCallback(async (pin: LensPin) => {
    const my = ++reqRef.current
    const row = rowById.get(pin.id)
    // Coverage pins always resolve via rowById (fast path); a plotted pin's row
    // always has coords so toPinRecord is non-null. Other lenses' pins may be
    // absent from the coverage row set — seed the drawer header from the LensPin
    // and let getDetachmentDrawerProps fill the rest (correction #7).
    const seeded: PinRecord = (row && toPinRecord(row)) || {
      id: pin.id, name: pin.name, status: pin.status as DetachmentStatus,
      detachmentId: null, clientId: null, clientName: null, city: null, area: null,
      contactNumber: null, lat: pin.lat, lng: pin.lng, approximate: pin.approximate,
      precision: pin.precision, source: pin.source, color: pin.fillColor,
      dcName: null, dcContact: null, dcEmployeeId: null, health: 'grey', authorized: 0, onDuty: 0,
      pooledIntoId: null, pooledIntoName: null,
    }
    setActive(seeded); setDrawer(null); setDrawerOpen(true)
    const res = await getDetachmentDrawerProps(pin.id)
    if (my !== reqRef.current) return // superseded by a later click
    if (!('error' in res)) setDrawer(res)
  }, [rowById])

  // Deep-link: open the focused site's command drawer once experience pins have
  // loaded. Mirrors the workforce focus effect above, but experience has no
  // dedicated site drawer (kept light) — it opens the shared command drawer via
  // openDrawer, which isn't defined until here, so this effect has to live below it.
  const expFocusApplied = useRef(false)
  useEffect(() => {
    if (expFocusApplied.current || !focusId || activeLens !== 'experience' || !exp) return
    const pin = exp.pins.find((p) => p.id === focusId)
    if (pin) { openDrawer(pin); expFocusApplied.current = true }
  }, [focusId, exp, activeLens, openDrawer])

  // Deep-link: open the focused site's command drawer once travel pins load.
  const tgFocusApplied = useRef(false)
  useEffect(() => {
    if (tgFocusApplied.current || !focusId || activeLens !== 'travel' || !tg) return
    const pin = tg.pins.find((p) => p.id === focusId)
    if (pin) { openDrawer(pin); tgFocusApplied.current = true }
  }, [focusId, tg, activeLens, openDrawer])

  // ── Heat Top-sites + CSV + click-through ────────────────────────────────
  const topSites = useMemo(() => topSitesByMetric(
    (rows ?? []).filter((r) => r.name).map((r) => ({ id: r.id, name: r.name, clientName: r.client_name })),
    heatValueById, 15,
  ), [rows, heatValueById])

  const onExportHeat = useCallback(async () => {
    if (exportingHeat) return
    setExportingHeat(true)
    try {
      const result = await exportHeatTopSitesCsv(serializedFilter, heatMetric, metricRequiresRange(heatMetric) ? heatRange : undefined)
      if ('error' in result) return
      // csv-ok: downloads a server-action-produced CSV (already escaped via escapeCsvCell in heat-export.ts); no inline CSV build here
      const blob = new Blob([result.csv], { type: 'text/csv;charset=utf-8' })
      const url = URL.createObjectURL(blob); const a = document.createElement('a')
      a.href = url; a.download = result.filename; document.body.appendChild(a); a.click()
      document.body.removeChild(a); URL.revokeObjectURL(url)
    } finally { setExportingHeat(false) }
  }, [exportingHeat, serializedFilter, heatMetric, heatRange])

  const onPickTopSite = useCallback((id: string) => {
    const row = rowById.get(id); if (!row) return
    const pin = coverageRowToPin(row); if (pin) openDrawer(pin)
  }, [rowById, openDrawer])

  // Derived counts (coverage summary strip)
  const total = rows?.length ?? 0
  const operational = rows?.filter((r) => r.status === 'operational').length ?? 0
  const singlePost = rows?.filter((r) => r.status === 'single_post').length ?? 0
  const plotted = rows?.filter((r) => r.latitude != null && r.longitude != null).length ?? 0
  const unmapped = total - plotted
  // Approximate pins HAVE coords (so they're "plotted"/hollow) but are city-centroid
  // imprecise — surface them separately from truly-unmapped as distinct chips.
  const approximate = rows?.filter((r) => r.geocode_precision === 'approximate').length ?? 0
  // Coverage-health counts for the summary-strip chips (red = critically short,
  // amber = short). Both ⊂ the "understaffed" preset (on_duty < authorized).
  const criticallyShort = rows?.filter((r) => r.health === 'red').length ?? 0
  const short = rows?.filter((r) => r.health === 'amber').length ?? 0
  const geocodeStale = rows?.filter((r) => r.geocode_stale).length ?? 0
  // Drift count: active-lens drift set size (coverage strip shows coverage count;
  // workforce strip is not rendered, so the active lens count is always coverage here).
  const coverageDriftCount = coverageDriftingIds.length
  const workforceDriftCount = wf?.driftingIds.length ?? 0
  const activeDriftCount = isWorkforce ? workforceDriftCount : coverageDriftCount
  // Data-gap count: pins with hasDataGap (coverage lens only; client-side computed).
  const dataGapCount = coverageDataGapIds.length

  // Detect if the active filter is "terminated" — to show the nudge
  const parsedFilter = parseDetachmentFilterFromParams(serializedFilter as Record<string, string | string[] | undefined>)
  const isTerminatedFilter = parsedFilter.status === 'terminated'
  // f3: bar only renders under the critically_short preset
  const isCriticallyShortPreset = parsedFilter.preset === 'critically_short'
  // isDriftingPreset declared earlier (near line ~385) to avoid forward-reference in useMemos.
  const criticallyShortSites: CriticallyShortSite[] = useMemo(
    () => (rows ?? [])
      .filter((r) => r.health === 'red')
      .map((r) => ({ id: r.id, name: r.name, gap: Math.max(0, (r.authorized ?? 0) - (r.on_duty ?? 0)) })),
    [rows],
  )

  if (err) return (
    <div className="p-6 text-sm text-red-600">
      Couldn&apos;t load the map.{' '}
      <button type="button" onClick={() => { setErr(false); setReloadTick((t) => t + 1) }} className={cn(TAP_MD, 'inline-flex items-center underline font-medium')}>Try again</button>
    </div>
  )
  // Only ever shown before the FIRST rows land (cold cache) — after that, stale
  // pins stay mounted through every refetch.
  if (rows === null) return <div className="p-6 text-sm text-gray-500">Loading map…</div>

  const busy = isTrouble ? troubleLoading : isWorkforce ? wfLoading : isExperience ? expLoading : isTravel ? tgLoading : (fetching || (displayMode === 'heat' && heatLoading))

  return (
    <div className="space-y-2">
      {/* Lens switcher (auto-hides when only one lens is accessible). */}
      <LensSwitcher lenses={accessibleLenses} value={activeLens} onChange={(k) => { if (lensKeys.has(k)) { setLens(k); writeStoredLens(k) } }} />

      {isTrouble ? (
        <div className="space-y-2">
          <TroubleControls
            access={troubleAccessResolved}
            troubleCats={troubleCats}
            onToggleCat={(c) => setTroubleCats((prev) => { const n = new Set(prev); n.has(c) ? n.delete(c) : n.add(c); return n })}
            onSelectAll={() => setTroubleCats(new Set(permittedCategories(troubleAccessResolved)))}
            onSelectNone={() => setTroubleCats(new Set())}
            troubleMode={troubleMode}
            onMode={setTroubleMode}
            troubleUnit={troubleUnit}
            onUnit={(u) => { setTroubleUnit(u); setTroublePlaying(false) }}
            troubleSteps={troubleSteps}
            troubleStep={troubleStep}
            onStep={setTroubleStep}
            troublePlaying={troublePlaying}
            onPlayToggle={() => setTroublePlaying((v) => !v)}
            troubleWeighted={troubleWeighted}
            onWeightedToggle={() => setTroubleWeighted((v) => !v)}
            troubleResolved={troubleResolved}
            onResolvedToggle={() => setTroubleResolved((v) => v === 'all' ? 'unresolved' : 'all')}
            troubleCounts={troubleCounts}
            windowEventCount={troubleWindowEvents.length}
            siteCount={troubleSites.length}
            unmappedCount={troubleUnmappedCount}
            sites={troubleSites}
          />
          {troubleLoading && (
            <p className="text-xs text-gray-400">Loading trouble data…</p>
          )}
          {!troubleLoading && troublePins.length === 0 && troubleData && (
            <p className="text-xs text-gray-400">No trouble sites in this window.</p>
          )}
          <TroubleTopSites
            sites={troubleTop}
            trends={troubleTrends}
            onPick={(s) => {
              const pin = troublePins.find((p) => p.id === s.detachmentId)
              if (pin) openDrawer(pin)
            }}
          />
        </div>
      ) : isWorkforce ? (
        <div className="space-y-1.5">
          <WorkforceChips
            totals={wf?.totals ?? EMPTY_TOTALS}
            selected={wfSelected}
            onToggle={toggleBucket}
            onPreset={applyPreset}
            onSelectAll={() => setWfSelected(new Set(WORKFORCE_BUCKETS))}
            onSelectNone={() => setWfSelected(new Set())}
            plotted={wf?.pins.length ?? 0}
            total={wf?.totalSites ?? 0}
            legacyPermOutCount={wf?.legacyPermOutCount ?? 0}
            mode={wfMode}
            start={wfRange.start}
            end={wfRange.end}
            onModeChange={(m) => { setWfMode(m); if (m === 'range') setStaleFocus(false) }}
            onRangeChange={(start, end) => setWfRange({ start, end })}
            permWindowDays={permWindowDays}
            onPermWindowChange={setPermWindowDays}
            borrowedAtHost={borrowedAtHost}
            onBorrowedAtHostChange={setBorrowedAtHost}
            staleRtbTotal={wf?.staleRtbTotal ?? 0}
            staleFocus={staleFocus}
            onStaleToggle={() => setStaleFocus((v) => !v)}
            delta={isWorkforce && wfMode === 'range' && wf && 'deltaByBucket' in wf ? (wf as WorkforceHistoryResult).deltaByBucket : undefined}
            onExport={onExport}
            exporting={exporting}
          />
          {wfErr && (
            <div className="rounded-md bg-red-50 border border-red-200 px-3 py-2 text-xs text-red-700" role="status">
              Couldn&apos;t load workforce data.{' '}
              <button type="button" onClick={() => setWfRetryTick((t) => t + 1)} className={cn(TAP_MD, 'inline-flex items-center underline font-medium')}>Try again</button>
            </div>
          )}
          {wf && !wfLoading && !wfErr && wf.pins.length === 0 && (
            <p className="text-xs text-gray-400">No sites match this filter.</p>
          )}
        </div>
      ) : isExperience ? (
        <div className="space-y-1.5">
          {expErr && (
            <div className="rounded-md bg-red-50 border border-red-200 px-3 py-2 text-xs text-red-700" role="status">
              Couldn&apos;t load experience data.{' '}
              <button type="button" onClick={() => setExpRetryTick((t) => t + 1)} className={cn(TAP_MD, 'inline-flex items-center underline font-medium')}>Try again</button>
            </div>
          )}
          {exp && !expLoading && !expErr && exp.totalSites > 0 && (
            <p className="text-xs text-gray-400">{exp.pins.length} of {exp.totalSites} sites plotted</p>
          )}
          {exp && !expLoading && !expErr && exp.pins.length === 0 && (
            <p className="text-xs text-gray-400">
              {exp.totalSites > 0
                ? 'Sites match this filter, but none have map coordinates yet.'
                : 'No sites match this filter.'}
            </p>
          )}
        </div>
      ) : isTravel ? (
        <div className="space-y-1.5">
          {tgErr && (
            <div className="rounded-md bg-red-50 border border-red-200 px-3 py-2 text-xs text-red-700" role="status">
              Couldn&apos;t load travel-grade data.{' '}
              <button type="button" onClick={() => setTgRetryTick((t) => t + 1)} className={cn(TAP_MD, 'inline-flex items-center underline font-medium')}>Try again</button>
            </div>
          )}
          {tg && !tgLoading && !tgErr && tg.totalSites > 0 && (
            <p className="text-xs text-gray-400">{tg.pins.length} of {tg.totalSites} sites plotted</p>
          )}
          {tg && !tgLoading && !tgErr && tg.pins.length === 0 && (
            <p className="text-xs text-gray-400">
              {tg.totalSites > 0
                ? 'Sites match this filter, but none have map coordinates yet.'
                : 'No sites match this filter.'}
            </p>
          )}
        </div>
      ) : (
        <>
          {/* Active-status counts come from `rows`, which is empty under the terminated
              filter (active .in excludes terminated) — so the strip would read a misleading
              "0 active". Hide it then; the nudge below is the meaningful content. */}
          {!isTerminatedFilter && (
            <MapSummaryStrip
              active={total}
              operational={operational}
              singlePost={singlePost}
              unmapped={unmapped}
              approximate={approximate}
              criticallyShort={criticallyShort}
              short={short}
              geocodeStale={geocodeStale}
              driftCount={activeDriftCount}
              onPickStatus={setStatusInUrl}
              onPickUnderstaffed={setUnderstaffedPreset}
              onPickCriticallyShort={setCriticallyShortPreset}
              onExportCriticallyShort={onExportCriticallyShort}
              onPickDrifting={setDriftingPreset}
              dataGapCount={dataGapCount}
              onPickDataGap={setDataGapPreset}
            />
          )}

          {isCriticallyShortPreset && (
            <CriticallyShortBar
              count={criticallyShortSites.length}
              sites={criticallyShortSites}
              canRoster={canRoster}
              onExport={onExportCriticallyShort}
              exporting={exportingCS}
            />
          )}

          {isTerminatedFilter && (
            <div className="rounded-md bg-amber-50 border border-amber-200 px-4 py-3 text-sm text-amber-800">
              <strong>{terminatedCount}</strong> terminated detachment{terminatedCount !== 1 ? 's' : ''} aren&apos;t on the map (not geocoded).{' '}
              <a
                href="/dashboard/admin/clients/detachments/geocoding"
                className={cn(TAP_MD, 'inline-flex items-center underline font-medium hover:text-amber-900 md:inline')}
              >
                Geocode them →
              </a>
            </div>
          )}

          {softErr && (
            <div className="rounded-md bg-red-50 border border-red-200 px-3 py-2 text-xs text-red-700" role="status" data-testid="map-soft-error">
              Couldn&apos;t update the pins — showing the last loaded set.{' '}
              <button type="button" onClick={() => setReloadTick((t) => t + 1)} className={cn(TAP_MD, 'inline-flex items-center underline font-medium')}>Try again</button>
            </div>
          )}

          {(() => {
            const heatTools = (
              <>
                <HeatControls
                  displayMode={displayMode}
                  onDisplayMode={(m) => { setDisplayMode(m); writeStoredDisplayMode(m) }}
                  metric={heatMetric}
                  onMetric={(k) => { setHeatMetric(k); writeStoredHeatMetric(k) }}
                  accessibleMetrics={accessibleMetrics}
                  range={heatRange}
                  onRange={(start, end) => setHeatRange({ start, end })}
                  asOf={heatAsOf}
                />
                {displayMode === 'heat' && (
                  <HeatTopSites
                    metric={heatMetric}
                    label={heatMetricDef(heatMetric).label}
                    sites={topSites}
                    empty={!heatLoading && topSites.length === 0}
                    onPick={onPickTopSite}
                    onExport={onExportHeat}
                    exporting={exportingHeat}
                    range={metricRequiresRange(heatMetric) ? heatRange : undefined}
                  />
                )}
              </>
            )
            if (!isMobile) return <div className="space-y-2">{heatTools}</div>
            return (
              <>
                <button
                  type="button"
                  onClick={() => setToolsOpen(true)}
                  className={cn(TAP_MD, 'inline-flex items-center gap-1 rounded-md border border-gray-300 bg-white px-2.5 py-1 text-xs font-medium text-gray-700 shadow-sm hover:bg-gray-50')}
                >
                  Map tools{displayMode === 'heat' ? ' · Heat' : ''}
                </button>
                <MapBottomSheet open={toolsOpen} onClose={() => setToolsOpen(false)}>
                  <div className="p-3 space-y-2">{heatTools}</div>
                </MapBottomSheet>
              </>
            )
          })()}

          <div className="flex items-center justify-between gap-2 text-xs text-gray-500">
            <span>
              {coverageComputedAt
                ? `Coverage as of ${formatPhtDateTime(new Date(coverageComputedAt), 'monthDay')}`
                : 'Coverage not yet computed'}
            </span>
            {canEdit && (
              <button
                type="button"
                onClick={onRefreshCoverage}
                disabled={isRefreshing}
                aria-busy={isRefreshing}
                data-testid="map-refresh-coverage"
                className={cn(TAP_MD, 'inline-flex items-center gap-1 rounded-md border border-gray-300 bg-white px-2.5 py-1 font-medium text-gray-700 shadow-sm hover:bg-gray-50 disabled:opacity-60')}
              >
                {isRefreshing ? 'Refreshing…' : 'Refresh coverage'}
              </button>
            )}
          </div>
        </>
      )}

      <div className="relative">
        {/* Keep-stale refetch treatment: the map stays mounted (tiles, zoom and
            pins intact) and dims under a non-blocking "Updating pins…" pill. */}
        <div className={busy ? 'opacity-60 transition-opacity' : 'transition-opacity'} aria-busy={busy}>
          <WorkforceViewContext.Provider value={{ mode: wfMode, start: wfRange.start, end: wfRange.end, openDrawer: (pin) => setWfDrawerPin(pin) }}>
            <TroubleViewContext.Provider value={{ siteById: troubleSiteById }}>
              <DetachmentMap
                pins={activePins}
                lens={activeRuntime}
                onOpenDrawer={openDrawer}
                remountKey={activeRemount}
                legendSlot={
                  isTrouble
                    ? <TroubleLegend className="absolute bottom-3 left-3 z-[1000]" />
                    : isWorkforce
                    ? <WorkforceLegend className="absolute bottom-3 left-3 z-[1000]" />
                    : isExperience
                    ? <ExperienceLegend className="absolute bottom-3 left-3 z-[1000]" />
                    : isTravel
                    ? <TravelGradeLegend className="absolute bottom-3 left-3 z-[1000]" />
                    : undefined
                }
                viewportKey={viewportKey}
                displayMode={isTrouble || isWorkforce || isExperience || isTravel ? 'pins' : displayMode}
                heatValueById={heatValueById}
                bubbleMode={isTrouble}
              />
            </TroubleViewContext.Provider>
          </WorkforceViewContext.Provider>
          <WorkforceSiteDrawer
            pin={wfDrawerPin}
            open={!!wfDrawerPin}
            onOpenChange={(o) => { if (!o) setWfDrawerPin(null) }}
            openCommandCenter={wfDrawerPin ? () => { const p = wfDrawerPin; setWfDrawerPin(null); openDrawer(p) } : undefined}
            canRoster={canRoster}
          />
        </div>
        {busy && (
          <div className="absolute inset-0 z-[1500] flex items-start justify-center pt-14 pointer-events-none" data-testid="map-refetch-overlay">
            <span className="inline-flex items-center gap-2 rounded-full bg-white/95 border border-gray-200 shadow px-3 py-1.5 text-xs font-medium text-gray-700">
              <span className="h-3.5 w-3.5 rounded-full border-2 border-gray-300 border-t-blue-600 animate-spin" aria-hidden="true" />
              {isTrouble ? 'Loading trouble…' : isWorkforce ? 'Loading workforce…' : isExperience ? 'Loading experience…' : isTravel ? 'Loading travel grades…' : 'Updating pins…'}
            </span>
          </div>
        )}
      </div>

      {active && (
        <DetachmentCommandDrawer
          open={drawerOpen} onOpenChange={setDrawerOpen}
          id={active.id} name={active.name} status={active.status}
          health={active.health}
          detachmentId={active.detachmentId} area={active.area} city={active.city ?? ''}
          dcName={active.dcName} dcContact={active.dcContact}
          clipboard={drawer?.clipboard ?? {
            name: active.name, contact_number: active.contactNumber,
            address_1: null, address_2: null, city: active.city ?? '',
            uniform_type: null, duty_ds_start: null,
          }}
          rosterClusterIds={drawer?.rosterClusterIds ?? [active.id]}
          canEdit={canEdit} canRoster={canRoster} canFileMovement={canFileMovement} triggerRef={triggerRef}
          onGeocoded={() => { clearPinCache(); setReloadTick((t) => t + 1) }}
        />
      )}
    </div>
  )
}
export default DetachmentMapView
