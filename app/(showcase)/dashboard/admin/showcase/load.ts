// app/(showcase)/dashboard/admin/showcase/load.ts
//
// Server-side data assembly for the showcase. NOT 'use server' — a plain
// server module called from the page (server component). RBAC: this loader
// demands the admin role and the Clients section itself (a layout gate is not run
// again on a partial navigation); the pin loader gates itself too. It adds
// nothing user-controllable.
//
// Stat definitions (spec fold #5 — MUST match the admin dashboard):
// • guardsOnDuty — live form of the `idof_deployed_total` KPI
//   (lib/detachments/idof-kpi-snapshot.ts): employees with status IN
//   EMPLOYEE_ON_DUTY_COUNTED_STATUSES ('on_duty','borrowed').
// • sites — active detachments (operational + single_post); exactly the rows
//   the pin loader returns (it is active-only), INCLUDING not-yet-geocoded ones.
// • clients — distinct client_id across those active detachments.

import { createClient } from '@/lib/supabase/server'
import { createAdminClient } from '@/lib/supabase/admin'
import { requireAdmin } from '@/lib/auth'
import { requireAdminSection } from '@/lib/admin-rbac/require'
import { getRequestTodayPHT } from '@/lib/datetime/request-now'
import { EMPLOYEE_ON_DUTY_COUNTED_STATUSES } from '@/lib/employee-statuses'
import { getDetachmentMapPins } from '@/app/dashboard/admin/clients/detachments/map/map-actions'
import {
  toPinRecord,
  rawDetachmentToMapRow,
  firstEmbed,
  type PinRecord,
  type RawDetachmentMapRow,
} from '@/app/dashboard/admin/clients/detachments/map/pin-record'
import type { SerializedFilter } from '@/components/admin/queue-page/bulk-selection'
import type { ShowcaseClient } from '@/lib/showcase/aggregate'
import type { TickerItem } from './TourLowerThird'
import { buildTimelineSites, earliestIdofStarts, type TimelineSite, type TimelineSourceRow } from '@/lib/showcase/timelapse'
import { loadTroubleEvents, getTroubleAccess } from '@/lib/trouble/data'
import type { TroubleEvent, TroubleAccess } from '@/lib/trouble/types'
import { fetchPagasaStatus } from '@/lib/pagasa/fetch'
import { resolveProvince, canonicalProvinceName } from '@/lib/pagasa/provinces'
import { buildSignalsByProvince } from '@/lib/pagasa/signals'
import { affectedProvinceFeatures, type AffectedFC } from '@/lib/pagasa/affected-provinces'
import { showcaseSitesUnderSignal, subsOwnByMain, typhoonRollup, type TyphoonSite, type TyphoonRollup } from '@/lib/pagasa/sites-under-signal'
import phProvinces from '@/lib/pagasa/ph-provinces.geo.json'
import type { PagasaStatus } from '@/lib/pagasa/types'

export type ShowcaseStats = { sites: number; guardsOnDuty: number; clients: number }

export type TyphoonData = {
  status: PagasaStatus
  affectedProvinces: AffectedFC
  sites: TyphoonSite[]
  rollup: TyphoonRollup
  notAssessed: number // [OOS] active sites not geocoded → can't be evaluated (honesty footnote)
}

export type ShowcaseTimeline = {
  sites: TimelineSite[]
  /** Data-completeness note (spec D2): N of M sites have recorded start dates. */
  withRealStart: number
  total: number
}

// One name for the ticker-item shape on both sides of the RSC boundary —
// type-only import from the client component, so nothing ships server-side.
export type TickerSeedItem = TickerItem

export type ShowcaseData = {
  pins: PinRecord[]
  // Terminated detachments that HAVE coordinates — kept SEPARATE from `pins`
  // (which stays active-only and drives stats/rail/aggregates). The status
  // filter merges these in on demand. NOTE: terminated sites aren't geocoded
  // yet (owner backfill chore), so this is usually empty today — the filter
  // chip shows the live count honestly.
  terminatedPins: PinRecord[]
  clients: ShowcaseClient[]
  stats: ShowcaseStats
  coverageComputedAt: string | null
  ticker: TickerSeedItem[]
  timeline: ShowcaseTimeline
  troubleEvents: TroubleEvent[]
  troubleAccess: TroubleAccess
  typhoon: TyphoonData
  /** Server-computed PHT calendar date — the time-lapse / trouble-step
   *  useMemos in ShowcaseApp.tsx used to derive this from Date.now() at
   *  render time (a 'use client' file), which risks React hydration #418. */
  today: string
}

export async function loadShowcaseData(): Promise<ShowcaseData> {
  await requireAdmin()
  await requireAdminSection('clients')
  const supabase = await createClient()

  const [pinResult, clientsRes, guardsRes, terminatedRes, tickerRes, timelineRes, idofRes, pagasaStatus] = await Promise.all([
    getDetachmentMapPins({} as SerializedFilter), // unfiltered → every active detachment
    // logo_url is NOT gated on logo_public here: this surface is the
    // full-detail internal tier (admin-gated via the route-group layout).
    // logo_public consent-gates ONLY the public-safe mode (spec §3.5 /
    // Track F) — its loader must filter; this one deliberately does not.
    (supabase as any).from('clients').select('id, name, logo_url, partner_since, sectors').order('name'),
    supabase
      .from('employees')
      .select('id', { count: 'exact', head: true })
      .in('status', [...EMPLOYEE_ON_DUTY_COUNTED_STATUSES]),
    // Terminated detachments WITH coordinates — for the status filter's
    // Terminated toggle. No coverage-health/commander embeds (terminated sites
    // have none → health defaults to grey); .not(...is null) keeps unmapped
    // terminated rows out (they can't plot anyway).
    // The site phone is read by the server, after the two gates at the top of this loader.
    (createAdminClient() as any)
      .from('detachments')
      .select(
        'id, name, status, detachment_id, client_id, clients(name), city, area, contact_number, latitude, longitude, geocode_precision, geocode_source',
      )
      .eq('status', 'terminated')
      .not('latitude', 'is', null)
      .not('longitude', 'is', null),
    // Ticker seed (D2 Tour mode): the last dozen sound-offs so the ticker is
    // alive the moment Tour starts; realtime INSERTs prepend after that.
    // guard_soundoffs has exactly one FK to detachments — hint it anyway.
    (supabase as any)
      .from('guard_soundoffs')
      .select('id, type, submitted_at, detachment_id, detachments!detachment_id(name)')
      .is('deleted_at', null)
      .order('submitted_at', { ascending: false })
      .limit(12),
    // Growth time-lapse (D2): per-site lifecycle dates. All 632 rows — terminated
    // included (they fade out at end_date once geocoded + backfilled).
    (supabase as any).from('detachments').select('id, status, start_date, end_date, created_at'),
    // IDOF fallback starts: 494 rows total (verified 2026-06-13) — safely under
    // the PostgREST 1000-row cap, so no pagination needed.
    (supabase as any).from('idof_entries').select('detachment_id, start_date').not('start_date', 'is', null),
    fetchPagasaStatus(),
  ])

  // A silent 0 on the wallboard is worse than a logged failure — surface DB
  // errors (Sentry picks up server console.error) while still rendering.
  if (clientsRes.error) console.error('[showcase] clients fetch failed', clientsRes.error)
  if (guardsRes.error) console.error('[showcase] guards count failed', guardsRes.error)
  if (terminatedRes.error) console.error('[showcase] terminated fetch failed', terminatedRes.error)
  if (tickerRes.error) console.error('[showcase] ticker seed fetch failed', tickerRes.error)
  if (timelineRes.error) console.error('[showcase] timeline fetch failed', timelineRes.error)
  if (idofRes.error) console.error('[showcase] idof starts fetch failed', idofRes.error)

  const pins = pinResult.rows.map(toPinRecord).filter((p): p is PinRecord => p !== null)

  const terminatedPins = ((terminatedRes.data ?? []) as RawDetachmentMapRow[])
    .map(rawDetachmentToMapRow)
    .map(toPinRecord)
    .filter((p): p is PinRecord => p !== null)

  const clientRows = (clientsRes.data ?? []) as Array<{
    id: string; name: string; logo_url: string | null; partner_since: string | null; sectors: string[] | null
  }>
  const clients: ShowcaseClient[] = clientRows.map((c) => ({
    id: c.id, name: c.name, logoUrl: c.logo_url, partnerSince: c.partner_since, sectors: c.sectors ?? [],
  }))

  const stats: ShowcaseStats = {
    sites: pinResult.rows.length,
    guardsOnDuty: guardsRes.count ?? 0,
    clients: new Set(pinResult.rows.map((r) => r.client_id).filter(Boolean)).size,
  }

  const ticker: TickerSeedItem[] = ((tickerRes.data ?? []) as Array<{
    id: string; type: string; submitted_at: string
    detachments: { name: string | null } | { name: string | null }[] | null
  }>).map((r) => ({
    id: r.id,
    kind: r.type,
    siteName: firstEmbed(r.detachments)?.name ?? null,
    at: r.submitted_at,
  }))

  const timelineRows = (timelineRes.data ?? []) as TimelineSourceRow[]
  const idofStarts = earliestIdofStarts(
    (idofRes.data ?? []) as Array<{ detachment_id: string | null; start_date: string | null }>,
  )
  const timeline: ShowcaseTimeline = {
    sites: buildTimelineSites(timelineRows, idofStarts),
    withRealStart: timelineRows.filter((r) => r.start_date !== null).length,
    total: timelineRows.length,
  }

  // Typhoon layer (PR9-typhoon): derive entirely from the already-loaded pins +
  // the memoized PAGASA status — no new query. Province filtering stays server-side
  // so the 285 KB ph-provinces GeoJSON never crosses the RSC boundary.
  const signalsByProvince = buildSignalsByProvince(pagasaStatus.signals)
  const provinceFor = (lat: number, lng: number): string | null => {
    const p = resolveProvince(lat, lng)
    return p ? canonicalProvinceName(p) : null
  }
  const typhoonSites = showcaseSitesUnderSignal(
    pins.map((p) => ({ id: p.id, name: p.name, clientId: p.clientId, lat: p.lat, lng: p.lng, onDuty: p.onDuty, authorized: p.authorized, pooled: p.health === 'pooled', pooledIntoId: p.pooledIntoId })),
    signalsByProvince,
    provinceFor,
    // From ALL raw pool members, so a sub with no coordinates (dropped by toPinRecord) still leaves its guards out of the main's own figure.
    subsOwnByMain(pinResult.rows),
  )
  const typhoon: TyphoonData = {
    status: pagasaStatus,
    affectedProvinces: affectedProvinceFeatures(signalsByProvince, phProvinces as never),
    sites: typhoonSites,
    rollup: typhoonRollup(typhoonSites),
    // [OOS] active sites the pin loader returned but toPinRecord dropped for missing
    // coords — they can't be point-in-polygon'd, so they're honestly "not assessed".
    notAssessed: pinResult.rows.length - pins.length,
  }

  // Trouble layer (PR9): events loaded once, RBAC-gated per category, scrubbed
  // client-side. getTroubleAccess() reuses the cached admin-access snapshot.
  const troubleAccess = await getTroubleAccess()
  const troubleEvents = await loadTroubleEvents(troubleAccess)

  return { pins, terminatedPins, clients, stats, coverageComputedAt: pinResult.coverageComputedAt, ticker, timeline, troubleEvents, troubleAccess, typhoon, today: getRequestTodayPHT() }
}
