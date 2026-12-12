// lib/showcase/public-feed.ts
//
// IO half of the consent-safe public map feed (spec §5). Service-role reads
// (the API route is PUBLIC — no session), pure transforms do the redaction.
// Reuses rawDetachmentToMapRow + toPinRecord but selects a MINIMAL column set:
// name/contact/health/supervisor are never fetched, so they cannot leak.

import 'server-only'
import { createAdminClient } from '@/lib/supabase/admin'
import { DETACHMENT_ACTIVE_STATUSES } from '@/lib/detachment-statuses'
import { POOL_MEMBER_SELECT, type PoolMemberRow } from '@/lib/detachments/pools'
import { sumPoolAuthorized } from '@/lib/showcase/pool-authorized'
import { loadPermanentCoverage } from '@/lib/idof/permanent-coverage'
import { selectAllInChunks } from '@/lib/supabase/chunked-in'
import { getRequestTodayPHT } from '@/lib/datetime/request-now'
import type { IdofEntry } from '@/types/master-lists'
import {
  rawDetachmentToMapRow,
  toPinRecord,
  type RawDetachmentMapRow,
} from '@/app/dashboard/admin/clients/detachments/map/pin-record'
import { buildPublicMapPayload, type PublicMapPayload, type PublicSitePin } from '@/lib/showcase/aggregate'
import type { ShowcaseClient } from '@/lib/showcase/aggregate'

// Minimal column set by design (spec §4 redaction): contact_number, the
// detachment_coverage_health embed, and the detachment_supervisors embed are
// DELIBERATELY omitted so contact/health/commander data is never even fetched
// — do not add them. rawDetachmentToMapRow tolerates the missing embeds → nulls.
// `name` is fetched only because rawDetachmentToMapRow requires it; it is dropped
// in the per-pin projection below and never reaches the payload.
const SELECT =
  'id, name, status, detachment_id, client_id, clients(name), city, area, latitude, longitude, geocode_precision, geocode_source'

// The IDOF columns the pooled authorized-headcount math reads (duty-utils signed counts + the reliever week).
const IDOF_SELECT = 'detachment_id, post_type, request_type, start_date, end_date, ' +
  'sun_ds_count, mon_ds_count, tue_ds_count, wed_ds_count, thu_ds_count, fri_ds_count, sat_ds_count, ' +
  'sun_ns_count, mon_ns_count, tue_ns_count, wed_ns_count, thu_ns_count, fri_ns_count, sat_ns_count'

export async function loadPublicShowcaseData(): Promise<PublicMapPayload> {
  const admin = createAdminClient()

  const [sitesRes, clientsRes, activeIdsRes] = await Promise.all([
    // Active, geocoded detachments only (a glow needs coords).
    (admin as any)
      .from('detachments')
      .select(SELECT)
      .in('status', [...DETACHMENT_ACTIVE_STATUSES])
      .not('latitude', 'is', null)
      .not('longitude', 'is', null),
    // Consented identity overlay — logo_public is the single gate (spec §4).
    (admin as any)
      .from('clients')
      .select('id, name, logo_url, partner_since, sectors')
      .eq('logo_public', true)
      .order('name'),
    // ALL active detachments (geocoded or not) — both the deployment headcount AND
    // the headline stats (sites/cities/clients) are operation-wide, so they must
    // include active sites that aren't yet on the map. The pool-member columns ride along so the
    // deployment headcount can count a main + its subs as ONE pool (loadAuthorizedGuardsToday).
    (admin as any)
      .from('detachments')
      .select(`${POOL_MEMBER_SELECT}, city, client_id`)
      .in('status', [...DETACHMENT_ACTIVE_STATUSES]),
  ])

  // Sites are data-critical: an empty sites result would publish a BLANK map +
  // "0 guards". Throw so the route returns an uncached 503 (and logs/alerts)
  // rather than ISR-caching a broken payload for 5 minutes. The same goes for the
  // all-active detachments read: it feeds the "guards deployed" headline, so a failure there would publish "0" (and empty
  // sites/cities/clients). Only the consented-clients overlay degrades gracefully — a missing logo/name is cosmetic.
  if (sitesRes.error) throw new Error(`[public-feed] sites fetch failed: ${sitesRes.error.message ?? sitesRes.error}`)
  if (clientsRes.error) console.error('[public-feed] clients fetch failed', clientsRes.error)
  if (activeIdsRes.error) {
    console.error('[public-feed] active detachment ids fetch failed', { error: activeIdsRes.error })
    throw new Error('[public-feed] active detachments fetch failed')
  }

  // Reuse the pin pipeline, then PROJECT to the minimal public shape (drop every
  // sensitive field before it leaves this function).
  const pins: PublicSitePin[] = ((sitesRes.data ?? []) as RawDetachmentMapRow[])
    .map(rawDetachmentToMapRow)
    .map(toPinRecord)
    .filter((p): p is NonNullable<typeof p> => p !== null)
    .map((p) => ({ city: p.city, area: p.area, lat: p.lat, lng: p.lng, clientId: p.clientId, clientName: p.clientName }))

  const consentedClients: ShowcaseClient[] = ((clientsRes.data ?? []) as Array<{
    id: string; name: string; logo_url: string | null; partner_since: string | null; sectors: string[] | null
  }>).map((c) => ({ id: c.id, name: c.name, logoUrl: c.logo_url, partnerSince: c.partner_since, sectors: c.sectors ?? [] }))

  const activeDetachments = (activeIdsRes.data ?? []) as Array<PoolMemberRow & { city: string | null; client_id: string | null }>
  const activeSites = activeDetachments.map((d) => ({ city: d.city, clientId: d.client_id }))

  const guardsDeployed = await loadAuthorizedGuardsToday(admin, activeDetachments)

  return buildPublicMapPayload({
    pins,
    activeSites,
    consentedClients,
    guardsDeployed,
    updatedAt: new Date().toISOString(),
  })
}

/**
 * "Guards deployed" = the IDOF AUTHORIZED HEADCOUNT for today, summed across all
 * active detachments (day + night posts). A main and its subs count as ONE pool
 * (sumPoolAuthorized → the §4 pooled per-shift clamp, the same neededToday the
 * coverage badge shows), so it never drifts from the staffing screens.
 *
 * Why IDOF and not a status/roster count:
 *  - IDOF `*_ds_count` / `*_ns_count` are HEAD COUNTS (guards per shift), so this
 *    is shift-length-agnostic — a 10-hour McDonald's post still counts as 1 guard.
 *    (Do NOT divide by 12; that would understate variable-shift sites.)
 *  - It is the authorized standing deployment, so it does NOT double-count
 *    relievers (the active-workforce body count did → ~2,026) and does NOT dip at
 *    night (the on-duty status count did → ~1,850, relievers included).
 */
export async function loadAuthorizedGuardsToday(admin: ReturnType<typeof createAdminClient>, active: PoolMemberRow[]): Promise<number> {
  if (active.length === 0) return 0
  const today = getRequestTodayPHT()
  const activeIds = active.map((d) => d.id)

  // Chunked at 50 ids (URL-length rule) AND paged to completion (PostgREST caps a response at 1,000 rows, so a
  // 50-id chunk can silently truncate). Only the lines effective today and only the columns the pure code reads.
  // A failed read fails the WHOLE figure — a short sum would publish a wrong "guards deployed" — so the route
  // returns its uncached 503 (as it does for a failed sites read) instead of caching a partial number.
  let idofRows: IdofEntry[]
  let covered: Set<string>
  try {
    ;[idofRows, covered] = await Promise.all([
      selectAllInChunks<IdofEntry>(activeIds, (chunk) =>
        (admin as any).from('idof_entries').select(IDOF_SELECT).in('detachment_id', chunk)
          .lte('start_date', today).or(`end_date.is.null,end_date.gte.${today}`)),
      // (b) the read above is date-filtered, so "is the store covered" is the date-free permanent read.
      loadPermanentCoverage(admin as any, activeIds),
    ])
  } catch (error) {
    console.error('[public-feed] idof fetch failed', { error })
    throw new Error('[public-feed] idof fetch failed')
  }

  // A pool counts once — Σ of per-member clamps can exceed the pooled per-shift clamp (spec §5.1 example: 8 vs 5).
  return sumPoolAuthorized(active, idofRows, today, covered)
}
