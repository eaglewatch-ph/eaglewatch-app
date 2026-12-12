// app/(showcase)/dashboard/admin/showcase/ShowcaseApp.tsx
'use client'

// Showcase orchestrator (spec §7 D1+D2): owns the spotlight selection,
// keyboard shortcuts (←/→ cycle clients, F fullscreen, Esc exit, 1/2/3
// theme, H health layer, T tour, G growth time-lapse), and the cinematic
// chrome layout over the MapLibre canvas. Theme is runtime-switchable
// with localStorage persistence.

import * as React from 'react'
import Link from 'next/link'
import { cn } from '@/lib/utils'
import { TAP_ALWAYS } from '@/lib/ui/tap-target'
import ShowcaseMapCanvas from './ShowcaseMapCanvas'
import ShowcaseSearchBox from './ShowcaseSearchBox'
import StatChips from './StatChips'
import LogoRail from './LogoRail'
import SpotlightCard from './SpotlightCard'
import TourLowerThird, { type TickerItem } from './TourLowerThird'
import TimeLapseControls from './TimeLapseControls'
import { monthSteps, visibleSiteIds } from '@/lib/showcase/timelapse'
import StatusFilter, { STATUS_ORDER, chromeChipStyle, CHROME_CHIP_CLASS, type ShowcaseStatusKey } from './StatusFilter'
import TroubleChips, { permittedCategories } from './TroubleChips'
import TroubleScrubber from './TroubleScrubber'
import { TroublePanel } from './TroublePanel'
import { TyphoonPanel } from './TyphoonPanel'
import { troubleStepKeys, eventsInWindow, aggregateTroubleSites, topTroubleSites, troubleSiteTrend } from '@/lib/trouble/aggregate'
import { troubleCsvRows } from '@/lib/trouble/export'
import { typhoonCsvRows } from '@/lib/pagasa/export'
import { escapeCsvCell } from '@/lib/csv'
import type { TyphoonSite } from '@/lib/pagasa/sites-under-signal'
import { CATEGORY_WEIGHTS_DEFAULT, TROUBLE_CATEGORIES, type TroubleCategory, type TroubleMode, type TroubleStepUnit, type TroublePinIndex, type TroubleSite } from '@/lib/trouble/types'
import { SHOWCASE_THEMES, THEME_ORDER, isShowcaseThemeKey, type ShowcaseThemeKey } from '@/lib/showcase/theme'
import ThemeSwitcher from './ThemeSwitcher'
import ShareControls from './ShareControls'
import { decodeShareState, encodeShareState, type ShareCamera, type ShareState } from '@/lib/showcase/share'
import { clientAggregates, railClients, cycleIndex } from '@/lib/showcase/aggregate'
import type { ShowcaseData } from './load'
import { useSoundoffFeed, type SoundoffEvent } from './useSoundoffFeed'
import { useCriticalIncidentFeed, type CriticalIncidentEvent } from './useCriticalIncidentFeed'
import type { CoverageHealth } from '@/lib/detachments/coverage'
import type { PinRecord } from '@/app/dashboard/admin/clients/detachments/map/pin-record'
import { readStorage } from '@/lib/safe-storage'
import { formatPhtDateTime } from '@/lib/datetime/pht-datetime'

// Realtime sound-off pulses (D2 fold #2). Pulses are keyed by soundoff id and
// self-expire after 4s. Pins are indexed by detachments.id (= PinRecord.id —
// NOT .detachmentId, which is the human-readable code).
export type MapPulse = { key: string; lng: number; lat: number; health: CoverageHealth }

export default function ShowcaseApp({ data }: { data: ShowcaseData }) {
  // Share-link bootstrap (D2 fold #1): the URL hash overrides persisted
  // defaults. Decoded once; the ref survives re-renders without re-applying.
  const initialShareRef = React.useRef<ShareState | null>(null)
  if (initialShareRef.current === null) {
    initialShareRef.current = decodeShareState(window.location.hash)
  }
  const initialShare = initialShareRef.current

  // Theme: persisted choice wins on revisit; URL-hash override wins over localStorage.
  // The whole app is ssr:false, so window is safe in initializers.
  const [themeKey, setThemeKey] = React.useState<ShowcaseThemeKey>(() => {
    if (initialShare.theme) return initialShare.theme
    const saved = readStorage('showcase-theme')
    return isShowcaseThemeKey(saved) ? saved : 'dark'
  })
  const theme = SHOWCASE_THEMES[themeKey]
  const selectTheme = React.useCallback((k: ShowcaseThemeKey) => {
    setThemeKey(k)
    try { window.localStorage.setItem('showcase-theme', k) } catch { /* private mode */ }
  }, [])

  const [spotlightId, setSpotlightId] = React.useState<string | null>(initialShare.clientId ?? null)
  const [highlightedSiteId, setHighlightedSiteId] = React.useState<string | null>(null)
  const [isFullscreen, setIsFullscreen] = React.useState(false)

  // Status filter (operational / single_post / terminated, combinable).
  // Defaults to the two active statuses ON, terminated OFF (historical).
  const [statuses, setStatuses] = React.useState<Set<ShowcaseStatusKey>>(
    () => new Set<ShowcaseStatusKey>((initialShare.statuses as ShowcaseStatusKey[] | undefined) ?? ['operational', 'single_post']),
  )
  const statusCounts = React.useMemo(
    () => ({
      operational: data.pins.filter((p) => p.status === 'operational').length,
      single_post: data.pins.filter((p) => p.status === 'single_post').length,
      terminated: data.terminatedPins.length,
    }),
    [data.pins, data.terminatedPins],
  )
  // Pins actually drawn = active pins whose status is selected + terminated when
  // its toggle is on. Rail/stats/aggregates stay on the full active set below.
  const visiblePins = React.useMemo(() => {
    const active = data.pins.filter((p) => statuses.has(p.status as ShowcaseStatusKey))
    return statuses.has('terminated') ? [...active, ...data.terminatedPins] : active
  }, [data.pins, data.terminatedPins, statuses])

  const toggleStatus = React.useCallback((k: ShowcaseStatusKey) => {
    setStatuses((prev) => {
      const next = new Set(prev)
      if (next.has(k)) next.delete(k)
      else next.add(k)
      return next
    })
  }, [])
  const selectAllStatuses = React.useCallback(() => setStatuses(new Set(STATUS_ORDER)), [])

  // Health layer (spec §7 D2 "executive" toggle): OFF = uniform accent pins.
  const [healthLayer, setHealthLayer] = React.useState(initialShare.healthLayer ?? true)

  const [pulses, setPulses] = React.useState<MapPulse[]>([])
  const [troublePulses, setTroublePulses] = React.useState<MapPulse[]>([])

  // Tour mode (spec §7 D2): kiosk-friendly rotating spotlight.
  // A QR'd tour link auto-starts the tour (kiosk bootstrapping).
  const [tourActive, setTourActive] = React.useState(initialShare.tour ?? false)
  const [chromeFaded, setChromeFaded] = React.useState(false)
  const [ticker, setTicker] = React.useState<TickerItem[]>(data.ticker)

  // Growth time-lapse (spec §7 D2). Mutually exclusive with Tour + spotlight.
  const [lapseActive, setLapseActive] = React.useState(false)
  const [lapseIndex, setLapseIndex] = React.useState(0)
  const [lapsePlaying, setLapsePlaying] = React.useState(false)
  const lapseSteps = React.useMemo(() => {
    // Server-computed (load.ts's todayPHT()) — a Date.now() read here would
    // risk React hydration #418 (this is a 'use client' file).
    return monthSteps(data.timeline.sites, data.today)
  }, [data.timeline.sites, data.today])

  // --- Trouble layer (PR9) ---
  const troubleSeed = initialShare
  const permitted = React.useMemo(() => permittedCategories(data.troubleAccess), [data.troubleAccess])
  const [troubleActive, setTroubleActive] = React.useState(troubleSeed.trouble ?? false)
  const [troubleMode, setTroubleMode] = React.useState<TroubleMode>(troubleSeed.troubleMode ?? 'window')
  const [troubleUnit, setTroubleUnit] = React.useState<TroubleStepUnit>(troubleSeed.troubleUnit ?? 'month')
  const [troubleStep, setTroubleStep] = React.useState(troubleSeed.troubleStep ?? 0)
  const [troublePlaying, setTroublePlaying] = React.useState(false)
  const [troubleWeighted, setTroubleWeighted] = React.useState(troubleSeed.troubleWeighted ?? false)
  const [troubleResolved, setTroubleResolved] = React.useState<'all' | 'unresolved'>(troubleSeed.troubleResolved ?? 'all')
  const [troubleCats, setTroubleCats] = React.useState<Set<TroubleCategory>>(
    () => new Set((troubleSeed.troubleCats as TroubleCategory[] | undefined)?.filter((c) => permitted.includes(c)) ?? permitted),
  )
  // Index into troubleTop used when touring through worst trouble sites.
  const [troubleTourIndex, setTroubleTourIndex] = React.useState(0)

  // --- Typhoon layer (PR9-typhoon) ---
  // [OOS] Auto-surface during a real storm: default ON when a cyclone is active AND
  // some of our sites are under signal — but ONLY when there is no incoming share-link
  // (an explicit shared/QR view is honored verbatim). Dismissible via Y / Esc.
  const [typhoonActive, setTyphoonActive] = React.useState(
    initialShare.typhoon ?? (Object.keys(initialShare).length === 0 && data.typhoon.status.active && data.typhoon.sites.length > 0),
  )
  const [typhoonTourIndex, setTyphoonTourIndex] = React.useState(0)
  const typhoonSiteLevels = React.useMemo(() => {
    const m = new globalThis.Map<string, number>()
    for (const s of data.typhoon.sites) m.set(s.id, s.level)
    return m
  }, [data.typhoon.sites])
  // Tour rotation order: highest signal first, capped.
  const typhoonTourSites = React.useMemo(
    () => [...data.typhoon.sites].sort((a, b) => b.level - a.level || a.name.localeCompare(b.name)).slice(0, 8),
    [data.typhoon.sites],
  )

  const allPinsById = React.useMemo(() => {
    const m = new Map<string, PinRecord>()
    for (const p of [...data.pins, ...data.terminatedPins]) m.set(p.id, p)
    return m
  }, [data.pins, data.terminatedPins])

  const lapsePins = React.useMemo(() => {
    if (!lapseActive) return null
    const step = lapseSteps[lapseIndex]
    if (!step) return []
    const ids = visibleSiteIds(data.timeline.sites, step)
    const out: PinRecord[] = []
    for (const id of ids) {
      const p = allPinsById.get(id)
      if (p) out.push(p)
    }
    return out
  }, [lapseActive, lapseIndex, lapseSteps, data.timeline.sites, allPinsById])

  const pinIndex = React.useMemo(() => {
    const m = new Map<string, PinRecord>()
    for (const p of data.pins) m.set(p.id, p)
    return m
  }, [data.pins])

  // Events filtered by selected category + resolved filter (critical only).
  const troubleFiltered = React.useMemo(() => data.troubleEvents.filter((e) => {
    if (!troubleCats.has(e.category)) return false
    if (troubleResolved === 'unresolved' && e.category === 'critical' && e.resolved === true) return false
    return true
  }), [data.troubleEvents, troubleCats, troubleResolved])

  const troubleSteps = React.useMemo(() => {
    // Server-computed (load.ts's todayPHT()) — a Date.now() read here would
    // risk React hydration #418 (this is a 'use client' file).
    return troubleStepKeys(data.troubleEvents, data.today, troubleUnit)
  }, [data.troubleEvents, data.today, troubleUnit])

  // Clamp the step index when the unit (and therefore step count) changes.
  React.useEffect(() => { setTroubleStep((i) => Math.min(i, Math.max(0, troubleSteps.length - 1))) }, [troubleSteps.length])

  const troublePinIndex: TroublePinIndex = React.useMemo(() => {
    const m: TroublePinIndex = new Map()
    for (const p of [...data.pins, ...data.terminatedPins]) m.set(p.id, { name: p.name, lat: p.lat, lng: p.lng })
    return m
  }, [data.pins, data.terminatedPins])

  // Memoized so the aggregation useMemo below isn't defeated by a fresh object each render.
  const weights = React.useMemo(() => troubleWeighted ? CATEGORY_WEIGHTS_DEFAULT
    : { critical: 1, biometric: 1, discipline: 1, awol_unverified: 1, awol: 1, awol_notice_sent: 1 }, [troubleWeighted])

  const troubleWindowEvents = React.useMemo(
    () => eventsInWindow(troubleFiltered, { mode: troubleMode, stepKey: troubleSteps[troubleStep] ?? troubleSteps[troubleSteps.length - 1] ?? '', unit: troubleUnit }),
    [troubleFiltered, troubleMode, troubleSteps, troubleStep, troubleUnit],
  )
  const { sites: troubleSites, unmappedCount } = React.useMemo(
    () => aggregateTroubleSites(troubleWindowEvents, troublePinIndex, weights),
    [troubleWindowEvents, troublePinIndex, weights],
  )
  const troubleTop = React.useMemo(() => topTroubleSites(troubleSites, 6), [troubleSites])

  const troubleTrends = React.useMemo(() => {
    const m = new Map<string, number[]>()
    for (const s of troubleTop) m.set(s.detachmentId, troubleSiteTrend(troubleFiltered, s.detachmentId, troubleSteps, troubleUnit))
    return m
  }, [troubleTop, troubleFiltered, troubleSteps, troubleUnit])

  // Per-category counts for the chips (whole dataset, not window-scoped).
  const troubleCounts = React.useMemo(() => {
    const c = { critical: 0, biometric: 0, discipline: 0, awol_unverified: 0, awol: 0, awol_notice_sent: 0 } as Record<TroubleCategory, number>
    for (const e of data.troubleEvents) c[e.category]++
    return c
  }, [data.troubleEvents])

  const toggleTroubleCat = React.useCallback((c: TroubleCategory) => {
    setTroubleCats((prev) => { const n = new Set(prev); n.has(c) ? n.delete(c) : n.add(c); return n })
  }, [])
  const enterTrouble = React.useCallback(() => { setTroubleActive(true); setLapseActive(false); setTyphoonActive(false) }, [])
  const exitTrouble = React.useCallback(() => { setTroubleActive(false); setTroublePlaying(false) }, [])

  const enterTyphoon = React.useCallback(() => { setTyphoonActive(true); setTroubleActive(false); setTroublePlaying(false); setLapseActive(false) }, [])
  const exitTyphoon = React.useCallback(() => { setTyphoonActive(false) }, [])

  const onTroubleSiteSelect = React.useCallback((s: TroubleSite) => {
    setCameraCommand((prev) => ({ camera: { lng: s.lng, lat: s.lat, zoom: 13 }, nonce: (prev?.nonce ?? 0) + 1 }))
  }, [])

  const exportTroubleCsv = React.useCallback(() => {
    const rows = troubleCsvRows(topTroubleSites(troubleSites, troubleSites.length))
    const csv = rows.map((r) => r.map((c) => escapeCsvCell(c)).join(',')).join('\n')
    const blob = new Blob([csv], { type: 'text/csv' })
    const url = URL.createObjectURL(blob)
    const a = document.createElement('a')
    a.href = url; a.download = 'trouble-sites.csv'; a.click()
    URL.revokeObjectURL(url)
  }, [troubleSites])

  const onTyphoonSiteSelect = React.useCallback((s: TyphoonSite) => {
    setSpotlightId(s.clientId)
    setHighlightedSiteId(s.id)
    const pin = visiblePins.find((p) => p.id === s.id)
    if (pin) setCameraCommand((prev) => ({ camera: { lng: pin.lng, lat: pin.lat, zoom: 11 }, nonce: (prev?.nonce ?? 0) + 1 }))
  }, [visiblePins])

  const exportTyphoonCsv = React.useCallback(() => {
    // [OOS] Client column from the already-loaded showcase clients.
    const clientNameById = new globalThis.Map(data.clients.map((c) => [c.id, c.name]))
    const rows = typhoonCsvRows(data.typhoon.sites, clientNameById)
    const csv = rows.map((r) => r.map((c) => escapeCsvCell(c)).join(',')).join('\n')
    const url = URL.createObjectURL(new Blob([csv], { type: 'text/csv' }))
    const a = document.createElement('a')
    a.href = url; a.download = 'typhoon-sites.csv'; a.click()
    URL.revokeObjectURL(url)
  }, [data.typhoon.sites, data.clients])

  const onSoundoff = React.useCallback((e: SoundoffEvent) => {
    if (!e.detachmentId) return
    const pin = pinIndex.get(e.detachmentId)
    if (!pin) return // not on the map (no coords / terminated) — skip quietly
    // Dedup by soundoff id — realtime can re-deliver after a reconnect, and a
    // duplicate React key would warn + strand the ring until both timers fire.
    setPulses((prev) => [
      ...prev.filter((q) => q.key !== e.id).slice(-11),
      { key: e.id, lng: pin.lng, lat: pin.lat, health: pin.health },
    ])
    window.setTimeout(() => {
      setPulses((prev) => prev.filter((q) => q.key !== e.id))
    }, 4_000)
    setTicker((prev) => [{ id: e.id, kind: e.kind, siteName: pin.name, at: e.submittedAt }, ...prev].slice(0, 30))
  }, [pinIndex])
  useSoundoffFeed(onSoundoff)

  const onCriticalIncident = React.useCallback((e: CriticalIncidentEvent) => {
    // Only pulse when the trouble layer is active AND critical category is selected.
    if (!troubleActive || !troubleCats.has('critical')) return
    // Resolve coords: prefer the event's own lat/lng, fall back to the pin index.
    let lat: number | null = e.lat
    let lng: number | null = e.lng
    if ((lat == null || lng == null) && e.detachmentId) {
      const pin = troublePinIndex.get(e.detachmentId)
      if (pin) { lat = pin.lat; lng = pin.lng }
    }
    if (lat == null || lng == null) return
    const key = `ci:${e.id}`
    setTroublePulses((prev) => [
      ...prev.filter((q) => q.key !== key).slice(-11),
      { key, lng, lat, health: 'red' as CoverageHealth },
    ])
    window.setTimeout(() => {
      setTroublePulses((prev) => prev.filter((q) => q.key !== key))
    }, 4_000)
  }, [troubleActive, troubleCats, troublePinIndex])
  useCriticalIncidentFeed(onCriticalIncident)

  const aggs = React.useMemo(() => clientAggregates(data.pins), [data.pins])
  const rail = React.useMemo(() => railClients(data.clients, aggs), [data.clients, aggs])

  const spotlightClient = spotlightId ? rail.find((c) => c.id === spotlightId) ?? null : null
  const spotlightAgg = spotlightId ? aggs.get(spotlightId) ?? null : null
  const highlightedPin = React.useMemo(
    () => (highlightedSiteId ? visiblePins.find((p) => p.id === highlightedSiteId) ?? null : null),
    [visiblePins, highlightedSiteId],
  )

  // Pick a client from the rail (logo click / arrow keys) — clears any
  // site-level highlight so the card shows the whole-client view.
  // Spotlighting a client/site exits Tour + Trouble (those views conflict with the
  // spotlight card) but intentionally leaves the Typhoon overlay ON — it's ambient
  // province shading, so picking a site during a storm keeps the storm context.
  const selectClient = React.useCallback((id: string | null) => {
    setTourActive(false)
    setTroubleActive(false)
    setTroublePlaying(false)
    setSpotlightId(id)
    setHighlightedSiteId(null)
  }, [])

  // Click a dot or logo badge → spotlight its client AND highlight that site.
  const selectPin = React.useCallback((clientId: string, siteId: string) => {
    setTourActive(false)
    setTroubleActive(false)
    setTroublePlaying(false)
    setSpotlightId(clientId)
    setHighlightedSiteId(siteId)
  }, [])

  // Search → spotlight + highlight the site (reusing selectPin) AND fly the camera
  // to it precisely via the existing cameraCommand path (Map PR8 §4.9).
  const onSearchPick = React.useCallback((p: PinRecord) => {
    selectPin(p.clientId ?? '', p.id)
    setCameraCommand((prev) => ({ camera: { lng: p.lng, lat: p.lat, zoom: 14 }, nonce: (prev?.nonce ?? 0) + 1 }))
  }, [selectPin])

  const cycle = React.useCallback(
    (dir: 1 | -1) => {
      setHighlightedSiteId(null)
      setSpotlightId((prev) => {
        const current = prev ? rail.findIndex((c) => c.id === prev) : -1
        const next = cycleIndex(current, dir, rail.length)
        return next === -1 ? null : rail[next].id
      })
    },
    [rail],
  )

  // Tour rotation: when trouble layer is active, rotate through the worst
  // trouble sites (troubleTop) instead of the logo-rail clients. When trouble
  // is inactive, fall back to the original rail-cycling behaviour.
  // `cycle` and `onTroubleSiteSelect` are both stable useCallbacks.
  React.useEffect(() => {
    if (!tourActive) return
    if (typhoonActive) {
      if (typhoonTourSites.length === 0) return
      setTyphoonTourIndex(0)
      onTyphoonSiteSelect(typhoonTourSites[0])
      const t = setInterval(() => {
        setTyphoonTourIndex((i) => {
          const next = (i + 1) % typhoonTourSites.length
          onTyphoonSiteSelect(typhoonTourSites[next])
          return next
        })
      }, 14_000)
      return () => clearInterval(t)
    }
    if (troubleActive) {
      // While the scrubber is playing it drives the window (and thus troubleTop)
      // every 700ms — auto-rotating the camera at the same time would just snap
      // back to the worst site each step. Let the scrubber own the view; resume
      // rotation when playback stops.
      if (troublePlaying) return
      if (troubleTop.length === 0) return
      setTroubleTourIndex(0)
      onTroubleSiteSelect(troubleTop[0])
      const t = setInterval(() => {
        setTroubleTourIndex((i) => {
          const next = (i + 1) % troubleTop.length
          onTroubleSiteSelect(troubleTop[next])
          return next
        })
      }, 14_000)
      return () => clearInterval(t)
    }
    if (rail.length === 0) return
    cycle(1)
    const t = setInterval(() => cycle(1), 14_000)
    return () => clearInterval(t)
  }, [tourActive, typhoonActive, typhoonTourSites, onTyphoonSiteSelect, troubleActive, troublePlaying, troubleTop, cycle, rail.length, onTroubleSiteSelect])

  // Time-lapse playback: advance one month every 500ms until the last step.
  React.useEffect(() => {
    if (!lapseActive || !lapsePlaying) return
    const t = setInterval(() => {
      setLapseIndex((i) => {
        if (i + 1 >= lapseSteps.length) { setLapsePlaying(false); return i }
        return i + 1
      })
    }, 500)
    return () => clearInterval(t)
  }, [lapseActive, lapsePlaying, lapseSteps.length])

  // Trouble playback: advance one step every 700ms until the last step.
  React.useEffect(() => {
    if (!troubleActive || !troublePlaying) return
    const t = setInterval(() => {
      setTroubleStep((i) => { if (i + 1 >= troubleSteps.length) { setTroublePlaying(false); return i } return i + 1 })
    }, 700)
    return () => clearInterval(t)
  }, [troubleActive, troublePlaying, troubleSteps.length])

  const enterLapse = React.useCallback(() => {
    setLapseActive(true)
    setLapsePlaying(true)
    setLapseIndex(0)
    setTourActive(false)
    setTroubleActive(false)
    setTroublePlaying(false)
    setTyphoonActive(false)
    setSpotlightId(null)
    setHighlightedSiteId(null)
  }, [])
  const exitLapse = React.useCallback(() => {
    setLapseActive(false)
    setLapsePlaying(false)
  }, [])

  // Camera tracked in a ref (no re-render per move) for the share-link encoder.
  const cameraRef = React.useRef<ShareCamera | null>(initialShare.camera ?? null)
  const onCameraChange = React.useCallback((c: ShareCamera) => { cameraRef.current = c }, [])
  const [cameraCommand, setCameraCommand] = React.useState<{ camera: ShareCamera; nonce: number } | null>(null)

  const buildHash = React.useCallback(() => encodeShareState({
    theme: themeKey,
    clientId: spotlightId,
    camera: cameraRef.current,
    statuses: [...statuses],
    healthLayer,
    tour: tourActive,
    trouble: troubleActive,
    troubleMode, troubleUnit, troubleStep,
    troubleCats: [...troubleCats],
    troubleWeighted,
    troubleResolved,
    typhoon: typhoonActive,
  }), [themeKey, spotlightId, statuses, healthLayer, tourActive, troubleActive, troubleMode, troubleUnit, troubleStep, troubleCats, troubleWeighted, troubleResolved, typhoonActive])

  const applyHash = React.useCallback((hash: string) => {
    const s = decodeShareState(hash)
    if (s.theme) selectTheme(s.theme)
    setSpotlightId(s.clientId ?? null)
    setHighlightedSiteId(null)
    setStatuses(new Set((s.statuses as ShowcaseStatusKey[] | undefined) ?? ['operational', 'single_post']))
    setHealthLayer(s.healthLayer ?? true)
    setTourActive(s.tour ?? false)
    setLapseActive(false)
    setLapsePlaying(false)
    setTroubleActive(s.trouble ?? false)
    setTyphoonActive(s.typhoon ?? false)
    setTroubleMode(s.troubleMode ?? 'window')
    setTroubleUnit(s.troubleUnit ?? 'month')
    setTroubleStep(s.troubleStep ?? 0)
    setTroubleWeighted(s.troubleWeighted ?? false)
    setTroubleResolved(s.troubleResolved ?? 'all')
    setTroubleCats(new Set((s.troubleCats as TroubleCategory[] | undefined)?.filter((c) => permitted.includes(c)) ?? permitted))
    if (s.camera) {
      setCameraCommand((prev) => ({ camera: s.camera!, nonce: (prev?.nonce ?? 0) + 1 }))
    }
  }, [selectTheme, permitted])

  // Chrome auto-fade (kiosk): in Tour, fade the top chrome after 6s idle;
  // any pointer activity wakes it. visibility:hidden (not just opacity) so
  // faded controls can't swallow clicks.
  React.useEffect(() => {
    if (!tourActive) { setChromeFaded(false); return }
    let timer = window.setTimeout(() => setChromeFaded(true), 6_000)
    const wake = () => {
      setChromeFaded(false)
      window.clearTimeout(timer)
      timer = window.setTimeout(() => setChromeFaded(true), 6_000)
    }
    window.addEventListener('pointermove', wake)
    window.addEventListener('pointerdown', wake)
    return () => {
      window.clearTimeout(timer)
      window.removeEventListener('pointermove', wake)
      window.removeEventListener('pointerdown', wake)
    }
  }, [tourActive])

  const toggleFullscreen = React.useCallback(() => {
    if (document.fullscreenElement) void document.exitFullscreen()
    else void document.documentElement.requestFullscreen()
  }, [])

  // Track fullscreen state for the button label (F key and the browser's own
  // exit paths both land here).
  React.useEffect(() => {
    const onChange = () => setIsFullscreen(!!document.fullscreenElement)
    document.addEventListener('fullscreenchange', onChange)
    return () => document.removeEventListener('fullscreenchange', onChange)
  }, [])

  // Keyboard: ←/→ cycle clients, F fullscreen, 1/2/3 theme, H health layer,
  // T tour, G growth time-lapse, Esc tour → lapse → (outside fullscreen)
  // clear spotlight. Same guard conventions as KeyboardShortcutLayer.
  React.useEffect(() => {
    function onKey(e: KeyboardEvent) {
      if (e.metaKey || e.ctrlKey || e.altKey) return
      const t = e.target as HTMLElement | null
      if (t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.tagName === 'SELECT' || t.isContentEditable)) return
      if (e.key === 'ArrowRight') { e.preventDefault(); cycle(1) }
      else if (e.key === 'ArrowLeft') { e.preventDefault(); cycle(-1) }
      else if (e.key === 'f' || e.key === 'F') { e.preventDefault(); toggleFullscreen() }
      else if (e.key === '1' || e.key === '2' || e.key === '3') {
        e.preventDefault()
        selectTheme(THEME_ORDER[Number(e.key) - 1])
      }
      else if (e.key === 'h' || e.key === 'H') { e.preventDefault(); setHealthLayer((v) => !v) }
      else if (e.key === 't' || e.key === 'T') {
        e.preventDefault()
        // Tour and time-lapse are mutually exclusive — starting the tour
        // mid-lapse must exit the lapse (mirrors enterLapse killing the tour).
        // Tour + trouble CAN now coexist (fold j): do NOT exit trouble here.
        if (lapseActive) exitLapse()
        setTourActive((v) => !v)
      }
      else if (e.key === 'g' || e.key === 'G') {
        e.preventDefault()
        if (lapseActive) exitLapse(); else enterLapse()
      }
      else if (e.key === 'i' || e.key === 'I') {
        e.preventDefault()
        if (permitted.length > 0) (troubleActive ? exitTrouble() : enterTrouble())
      }
      else if (e.key === 'y' || e.key === 'Y') {
        e.preventDefault()
        typhoonActive ? exitTyphoon() : enterTyphoon()
      }
      else if (e.key === 'Escape') {
        // Browsers exit fullscreen on Esc natively. Priority: tour, then
        // typhoon, then trouble, then the time-lapse, then (outside fullscreen) clear the spotlight.
        if (tourActive) setTourActive(false)
        else if (typhoonActive) exitTyphoon()
        else if (troubleActive) exitTrouble()
        else if (lapseActive) exitLapse()
        else if (!document.fullscreenElement) selectClient(null)
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [cycle, toggleFullscreen, selectClient, selectTheme, tourActive, lapseActive, enterLapse, exitLapse, troubleActive, enterTrouble, exitTrouble, permitted, typhoonActive, enterTyphoon, exitTyphoon])

  return (
    <div className="relative h-full w-full" style={{ background: theme.chrome.bg }}>
      <ShowcaseMapCanvas
        pins={lapsePins ?? visiblePins}
        theme={theme}
        spotlightClient={spotlightClient}
        onPinSelect={selectPin}
        highlightedSiteId={highlightedSiteId}
        healthLayer={healthLayer}
        pulses={pulses}
        tourActive={tourActive}
        onCameraChange={onCameraChange}
        initialCamera={initialShare.camera ?? null}
        cameraCommand={cameraCommand}
        troubleActive={troubleActive}
        troubleSites={troubleSites}
        onTroubleSiteClick={onTroubleSiteSelect}
        troublePulses={troublePulses}
        troubleStep={troubleStep}
        troublePlaying={troublePlaying}
        typhoonActive={typhoonActive}
        affectedProvinces={data.typhoon.affectedProvinces}
        typhoonSiteLevels={typhoonSiteLevels}
      />

      {/* Top chrome: wordmark + stat chips (left), controls (right).
          Reflows on small screens: below xl the left block stacks ABOVE the
          control cluster (which flex-wraps) so every control stays reachable
          at phone/tablet widths; xl+ restores the original single-row
          wallboard layout unchanged. Top padding respects the notch safe area
          on mobile (no-op on desktop where the inset is 0). */}
      <div
        className="pointer-events-none absolute inset-x-0 top-0 z-10 flex flex-col gap-3 p-4 pt-[max(1rem,env(safe-area-inset-top))] xl:flex-row xl:items-start xl:justify-between xl:gap-4"
        style={{
          opacity: chromeFaded ? 0 : 1,
          visibility: chromeFaded ? 'hidden' : 'visible',
          transition: 'opacity 700ms ease, visibility 700ms',
        }}
      >
        <div className="pointer-events-auto">
          <div className="mb-3 flex items-baseline gap-2">
            <span className="text-sm font-bold uppercase tracking-[0.3em]" style={{ color: theme.chrome.text }}>
              Eaglewatch
            </span>
            <span className="text-[11px] uppercase tracking-[0.2em]" style={{ color: theme.chrome.textMuted }}>
              Live operations
            </span>
          </div>
          <StatChips stats={data.stats} theme={theme} />
          <div className="mt-3 flex flex-wrap items-center gap-1.5">
            <StatusFilter
              selected={statuses}
              counts={statusCounts}
              onToggle={toggleStatus}
              onAll={selectAllStatuses}
              theme={theme}
            />
            <button
              type="button"
              onClick={() => setHealthLayer((v) => !v)}
              aria-pressed={healthLayer}
              title="Toggle coverage-health colors (H)"
              className={cn(CHROME_CHIP_CLASS, TAP_ALWAYS)}
              style={chromeChipStyle(theme, healthLayer)}
            >
              Health colors
            </button>
            {permitted.length > 0 && (
              <button type="button" onClick={() => (troubleActive ? exitTrouble() : enterTrouble())} aria-pressed={troubleActive} title="Trouble layer (I)" className={cn(CHROME_CHIP_CLASS, TAP_ALWAYS)} style={chromeChipStyle(theme, troubleActive)}>
                Trouble
              </button>
            )}
            <button type="button" onClick={() => (typhoonActive ? exitTyphoon() : enterTyphoon())} aria-pressed={typhoonActive} title="Typhoon / storm-signal layer (Y)" className={cn(CHROME_CHIP_CLASS, TAP_ALWAYS)} style={chromeChipStyle(theme, typhoonActive)}>
              Typhoon{data.typhoon.status.active && data.typhoon.sites.length > 0 ? ' ⛈' : ''}
            </button>
            {data.typhoon.status.active && data.typhoon.rollup.sites > 0 && (
              <span className={CHROME_CHIP_CLASS} style={{ ...chromeChipStyle(theme, false), cursor: 'default' }} title="Eaglewatch sites under a wind signal">
                ⛈ {data.typhoon.rollup.sites} site{data.typhoon.rollup.sites === 1 ? '' : 's'} · {data.typhoon.rollup.guards} on duty
              </span>
            )}
          </div>
          {troubleActive && (
            <div className="mt-2 flex flex-col gap-1.5">
              <TroubleChips selected={troubleCats} counts={troubleCounts} access={data.troubleAccess} onToggle={toggleTroubleCat} onAll={() => setTroubleCats(new Set(permitted))} onNone={() => setTroubleCats(new Set())} theme={theme} />
              <div className="flex flex-wrap items-center gap-1.5">
                <button type="button" onClick={() => setTroubleWeighted((v) => !v)} aria-pressed={troubleWeighted} title="Weight critical incidents heavier" className={cn(CHROME_CHIP_CLASS, TAP_ALWAYS)} style={chromeChipStyle(theme, troubleWeighted)}>Severity weight</button>
                <button type="button" onClick={() => setTroubleResolved((v) => (v === 'all' ? 'unresolved' : 'all'))} aria-pressed={troubleResolved === 'unresolved'} title="Show only unresolved critical incidents" className={cn(CHROME_CHIP_CLASS, TAP_ALWAYS)} style={chromeChipStyle(theme, troubleResolved === 'unresolved')}>Unresolved only</button>
              </div>
            </div>
          )}
          <div className="mt-2">
            <ShowcaseSearchBox pins={visiblePins} onPick={onSearchPick} theme={theme} />
          </div>
          {data.coverageComputedAt && (
            <div className="mt-2 text-[10px] uppercase tracking-[0.18em]" style={{ color: theme.chrome.textMuted }}>
              Coverage as of {formatPhtDateTime(data.coverageComputedAt, 'monthDay')}
            </div>
          )}
        </div>
        <div className="pointer-events-auto flex flex-wrap items-center gap-2">
          <ThemeSwitcher active={themeKey} onSelect={selectTheme} theme={theme} />
          <ShareControls buildHash={buildHash} onApplyHash={applyHash} theme={theme} />
          <Link href="/dashboard/admin/showcase/preview" className={cn(CHROME_CHIP_CLASS, TAP_ALWAYS, 'inline-flex items-center')} style={chromeChipStyle(theme, false)} title="Audit exactly what the public sees">Public preview</Link>
          <button
            type="button"
            onClick={() => {
              if (lapseActive) exitLapse()
              // Tour + trouble CAN now coexist (fold j): do NOT exit trouble here.
              setTourActive((v) => !v)
            }}
            aria-pressed={tourActive}
            title="Rotating client tour for the wallboard (T)"
            className={cn(TAP_ALWAYS, 'rounded-xl border px-3 py-2 text-xs font-medium backdrop-blur-md transition-opacity hover:opacity-80')}
            style={{
              background: tourActive ? theme.chrome.accent : theme.chrome.panel,
              borderColor: theme.chrome.panelBorder,
              color: tourActive ? theme.chrome.bg : theme.chrome.text,
            }}
          >
            {tourActive ? '■ Exit tour (T)' : '▶ Tour (T)'}
          </button>
          <button
            type="button"
            onClick={() => (lapseActive ? exitLapse() : enterLapse())}
            aria-pressed={lapseActive}
            title="Growth time-lapse (G)"
            className={cn(TAP_ALWAYS, 'rounded-xl border px-3 py-2 text-xs font-medium backdrop-blur-md transition-opacity hover:opacity-80')}
            style={{
              background: lapseActive ? theme.chrome.accent : theme.chrome.panel,
              borderColor: theme.chrome.panelBorder,
              color: lapseActive ? theme.chrome.bg : theme.chrome.text,
            }}
          >
            Growth (G)
          </button>
          <button
            type="button"
            onClick={toggleFullscreen}
            className={cn(TAP_ALWAYS, 'rounded-xl border px-3 py-2 text-xs font-medium backdrop-blur-md transition-opacity hover:opacity-80')}
            style={{ background: theme.chrome.panel, borderColor: theme.chrome.panelBorder, color: theme.chrome.text }}
          >
            {isFullscreen ? 'Exit full screen (F)' : 'Full screen (F)'}
          </button>
          <Link
            href="/dashboard/admin"
            className={cn(TAP_ALWAYS, 'inline-flex items-center rounded-xl border px-3 py-2 text-xs font-medium backdrop-blur-md transition-opacity hover:opacity-80')}
            style={{ background: theme.chrome.panel, borderColor: theme.chrome.panelBorder, color: theme.chrome.textMuted }}
          >
            ✕ Exit
          </Link>
        </div>
      </div>

      {/* Bottom chrome: growth time-lapse in lapse mode; tour lower-third in
          tour mode; spotlight card + logo rail otherwise. Lapse takes
          precedence so the scrubber is always accessible while active. */}
      {lapseActive ? (
        <div className="pointer-events-none absolute inset-x-0 bottom-0 z-10 flex justify-center p-4">
          <TimeLapseControls
            steps={lapseSteps}
            index={lapseIndex}
            playing={lapsePlaying}
            visibleCount={(lapsePins ?? []).length}
            completeness={{ withRealStart: data.timeline.withRealStart, total: data.timeline.total }}
            onIndexChange={(i) => { setLapsePlaying(false); setLapseIndex(i) }}
            onTogglePlay={() => setLapsePlaying((v) => !v)}
            onExit={exitLapse}
            theme={theme}
          />
        </div>
      ) : tourActive ? (
        <TourLowerThird client={spotlightClient} aggregate={spotlightAgg} ticker={ticker} theme={theme} troubleSite={troubleActive ? (troubleTop[troubleTourIndex] ?? null) : null} typhoonSite={typhoonActive ? (typhoonTourSites[typhoonTourIndex] ?? null) : null} />
      ) : troubleActive ? (
        <>
          {/* desktop: floating right rail (left side holds the trouble chips +
              severity/resolved toggles + search, which this would otherwise cover) */}
          <div className="pointer-events-none absolute right-4 top-44 z-10 hidden xl:block">
            <TroublePanel sites={troubleTop} onSelect={onTroubleSiteSelect} theme={theme} trends={troubleTrends} />
          </div>
          {/* bottom stack: panel above scrubber on mobile only, scrubber always */}
          <div className="pointer-events-none absolute inset-x-0 bottom-0 z-10 flex flex-col items-center gap-2 p-4">
            <div className="pointer-events-auto w-full max-w-3xl xl:hidden">
              <TroublePanel sites={troubleTop} onSelect={onTroubleSiteSelect} theme={theme} trends={troubleTrends} />
            </div>
            <TroubleScrubber
              steps={troubleSteps} index={troubleStep} unit={troubleUnit} mode={troubleMode} playing={troublePlaying}
              eventCount={troubleWindowEvents.length} siteCount={troubleSites.length} unmappedCount={unmappedCount}
              onIndexChange={(i) => { setTroublePlaying(false); setTroubleStep(i) }}
              onTogglePlay={() => setTroublePlaying((v) => !v)}
              onModeChange={setTroubleMode} onUnitChange={setTroubleUnit}
              onExit={exitTrouble} onExportCsv={exportTroubleCsv} theme={theme}
            />
          </div>
        </>
      ) : typhoonActive ? (
        <>
          <div className="pointer-events-none absolute right-4 top-44 z-10 hidden xl:block">
            <TyphoonPanel data={data.typhoon} onSelect={onTyphoonSiteSelect} onExportCsv={exportTyphoonCsv} theme={theme} />
          </div>
          <div className="pointer-events-none absolute inset-x-0 bottom-0 z-10 flex justify-center p-4">
            <div className="pointer-events-auto w-full max-w-3xl xl:hidden">
              <TyphoonPanel data={data.typhoon} onSelect={onTyphoonSiteSelect} onExportCsv={exportTyphoonCsv} theme={theme} />
            </div>
          </div>
        </>
      ) : (
        <div className="pointer-events-none absolute inset-x-0 bottom-0 z-10 flex flex-col items-start gap-3 p-4">
          {spotlightClient && spotlightAgg && (
            <SpotlightCard
              client={spotlightClient}
              aggregate={spotlightAgg}
              theme={theme}
              onClose={() => selectClient(null)}
              highlightedPin={highlightedPin}
            />
          )}
          <div className="w-full">
            <LogoRail clients={rail} activeId={spotlightId} onSelect={selectClient} theme={theme} />
          </div>
        </div>
      )}
    </div>
  )
}
