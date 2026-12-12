// lib/showcase/aggregate.ts
//
// Pure helpers for the showcase map (no IO, no React) — unit-tested.

import type { PinRecord } from '@/app/dashboard/admin/clients/detachments/map/pin-record'

export type ShowcaseClient = {
  id: string
  name: string
  logoUrl: string | null
  partnerSince: string | null // YYYY-MM-DD or null
  sectors: string[]
}

export type ClientAggregate = { sites: number; guards: number }

/** Per-client {sites, guards-on-duty} over the MAPPED pins. `guards` sums the
 *  coverage-health on_duty snapshot per site (same number the pin popup shows).
 *  A pooled sub counts as a site but adds no guards: its main's on_duty is the POOL total, which already includes them. */
export function clientAggregates(pins: PinRecord[]): Map<string, ClientAggregate> {
  const m = new Map<string, ClientAggregate>()
  for (const p of pins) {
    if (!p.clientId) continue
    const agg = m.get(p.clientId) ?? { sites: 0, guards: 0 }
    agg.sites += 1
    if (p.health !== 'pooled') agg.guards += p.onDuty
    m.set(p.clientId, agg)
  }
  return m
}

/** Bounding box [west, south, east, north]; null when there is nothing to frame. */
export function boundsForPins(pins: PinRecord[]): [number, number, number, number] | null {
  let w = Infinity, s = Infinity, e = -Infinity, n = -Infinity
  for (const p of pins) {
    if (p.lng < w) w = p.lng
    if (p.lng > e) e = p.lng
    if (p.lat < s) s = p.lat
    if (p.lat > n) n = p.lat
  }
  return Number.isFinite(w) ? [w, s, e, n] : null
}

/** Rail order: clients with ≥1 mapped pin, biggest deployment first (ties A→Z). */
export function railClients(clients: ShowcaseClient[], aggs: Map<string, ClientAggregate>): ShowcaseClient[] {
  return clients
    .filter((c) => aggs.has(c.id))
    .sort((a, b) => (aggs.get(b.id)!.guards - aggs.get(a.id)!.guards) || a.name.localeCompare(b.name))
}

/** ←/→ cycling over the rail. current = -1 means nothing spotlighted (enter at
 *  the start going right, the end going left). Empty rail stays at -1. */
export function cycleIndex(current: number, dir: 1 | -1, length: number): number {
  if (length <= 0) return -1
  if (current < 0) return dir === 1 ? 0 : length - 1
  return (current + dir + length) % length
}

/** Year of clients.partner_since for the spotlight card; null when absent/garbage. */
export function partnerYear(partnerSince: string | null): string | null {
  const y = partnerSince?.slice(0, 4) ?? ''
  return /^\d{4}$/.test(y) ? y : null
}

// ── Public-safe map feed (PR6a) ─────────────────────────────────────────────
// Pure redaction + aggregation for the consent-safe public /map feed. Binding
// privacy contract: spec §4 — city-level glows only, zero precise public coords,
// logo_public gates client IDENTITY (not location). These functions take an
// ALREADY-minimal site shape (no name/contact/health are even fetched) and the
// set of consented client ids, and emit the redacted payload.

/** City-glow coordinate granularity. 2 dp ≈ 1.1 km — a neighborhood-level glow,
 *  never a precise pin. The published value is ALWAYS coarsened to 2 dp, so it is
 *  never a precise coordinate regardless of input. For real-world geocoded coords
 *  (high-precision from Places/GPS) the rounded single-site centroid also won't
 *  equal the raw site coord; only an input already at exact 2 dp would coincide,
 *  and even then it's still a ~1.1 km value, not a precise pin. Tunable; owner
 *  signs off on the resulting map (spec §9). */
export const GLOW_COORD_DP = 2

export function coarsenCoord(n: number): number {
  const f = 10 ** GLOW_COORD_DP
  return Math.round(n * f) / f
}

/** The ONLY per-site fields the public loader fetches. No name/contact/health/
 *  on-duty are selected, so they cannot leak. */
export type PublicSitePin = {
  city: string | null
  area: string | null
  lat: number
  lng: number
  clientId: string | null
  clientName: string | null
}

export type PublicCity = {
  city: string
  area: string | null
  siteCount: number
  lat: number
  lng: number
  /** Consented client names with ≥1 site in this city (logo_public only); [] otherwise. */
  clients: string[]
}

export type PublicConsentedClient = { name: string; logoUrl: string | null; partnerSince: string | null; sectors: string[] }

export type PublicMapPayload = {
  cities: PublicCity[]
  stats: { sites: number; cities: number; guardsDeployed: number; clients: number }
  consentedClients: PublicConsentedClient[]
  updatedAt: string
}

/** Sites within this many km of a cluster's running centroid join it — merges
 *  district-level clusters whose free-text `city` labels disagree (e.g. Libis /
 *  Eastwood / "Quezon" / "Quezon City" are one place). Tunable; owner signs off
 *  on the resulting map (spec §9). */
export const CLUSTER_RADIUS_KM = 2.5

/** Second-pass dedup radius: clusters that resolve to the SAME label in the same
 *  region and sit within this distance collapse into ONE glow (e.g. a neighborhood
 *  whose sites spill past CLUSTER_RADIUS_KM into two same-named glows). Bounded so
 *  genuinely spread-out same-name coverage stays as separate glows. Tunable; owner
 *  signs off on the resulting map (spec §9). */
export const MERGE_SAME_LABEL_KM = 5

/** Sub-city districts → their parent LGU. Lets the public map label a cluster
 *  "<district>, <city>" (e.g. "Cubao, Quezon City"). Keys are lowercase. */
const KNOWN_DISTRICTS: Record<string, string> = {
  cubao: 'Quezon City', fairview: 'Quezon City', novaliches: 'Quezon City', timog: 'Quezon City',
  eastwood: 'Quezon City', libis: 'Quezon City', diliman: 'Quezon City', commonwealth: 'Quezon City',
  katipunan: 'Quezon City', alabang: 'Muntinlupa', greenhills: 'San Juan',
}

function kmBetween(aLat: number, aLng: number, bLat: number, bLng: number): number {
  const R = 6371
  const dLat = ((bLat - aLat) * Math.PI) / 180
  const meanLat = (((aLat + bLat) / 2) * Math.PI) / 180
  const dLng = (((bLng - aLng) * Math.PI) / 180) * Math.cos(meanLat)
  return R * Math.sqrt(dLat * dLat + dLng * dLng)
}

/** Group active site pins by proximity → one glow per cluster, positioned at
 *  the COARSENED centroid. Sites within CLUSTER_RADIUS_KM of a cluster's
 *  running centroid merge into it, so nearby mis-labelled districts (e.g. Libis
 *  / Eastwood / "Quezon" / "Quezon City") collapse into one glow. Cluster label
 *  = "<neighborhood>, <city>" when a known district and a city are both present
 *  (the neighborhood's own parent LGU wins over a conflicting boundary city);
 *  district-only clusters infer the parent city; plain cities/provinces stay as
 *  a single name. A second pass then collapses any glows that resolve to the SAME
 *  label within MERGE_SAME_LABEL_KM into one, so a neighborhood whose sites spill
 *  past CLUSTER_RADIUS_KM still renders as a single glow. Client names appear only
 *  when that client is in `consentedIds`. */
export function aggregatePublicCities(pins: PublicSitePin[], consentedIds: Set<string>): PublicCity[] {
  type Cluster = { latSum: number; lngSum: number; n: number; area: string | null; members: Array<{ city: string | null; lat: number; lng: number }>; clients: Set<string> }
  const clusters: Cluster[] = []
  const sorted = [...pins].sort((a, b) => a.lat - b.lat || a.lng - b.lng)
  for (const p of sorted) {
    let best: Cluster | null = null
    let bestD = Infinity
    for (const c of clusters) {
      const d = kmBetween(p.lat, p.lng, c.latSum / c.n, c.lngSum / c.n)
      if (d <= CLUSTER_RADIUS_KM && d < bestD) { best = c; bestD = d }
    }
    if (!best) { best = { latSum: 0, lngSum: 0, n: 0, area: p.area, members: [], clients: new Set() }; clusters.push(best) }
    best.latSum += p.lat; best.lngSum += p.lng; best.n += 1
    if (!best.area && p.area) best.area = p.area
    best.members.push({ city: p.city, lat: p.lat, lng: p.lng })
    if (p.clientId && p.clientName && consentedIds.has(p.clientId)) best.clients.add(p.clientName)
  }
  const norm = (s: string | null) => (s ?? '').toLowerCase().trim()
  // Most-common city among a member subset; ties broken by the site nearest the
  // cluster centroid (anchor names the area), then alphabetically.
  const modeLabel = (members: Array<{ city: string | null; lat: number; lng: number }>, cLat: number, cLng: number): string => {
    const counts = new Map<string, number>()
    for (const m of members) { const c = (m.city ?? '').trim(); if (c) counts.set(c, (counts.get(c) ?? 0) + 1) }
    if (counts.size === 0) return ''
    let maxN = 0
    for (const n of counts.values()) if (n > maxN) maxN = n
    const tied = [...counts.keys()].filter((c) => counts.get(c) === maxN)
    if (tied.length === 1) return tied[0]
    let best = ''
    let bestD = Infinity
    for (const city of tied) {
      let d = Infinity
      for (const m of members) if ((m.city ?? '').trim() === city) d = Math.min(d, kmBetween(cLat, cLng, m.lat, m.lng))
      if (d < bestD || (d === bestD && city.localeCompare(best) < 0)) { best = city; bestD = d }
    }
    return best
  }
  // Label = "<neighborhood>, <city>" when a known district is present alongside a
  // city; district-only clusters infer the parent city; plain cities/provinces
  // stay as a single name.
  const labelFor = (members: Array<{ city: string | null; lat: number; lng: number }>, cLat: number, cLng: number): string => {
    const districts = members.filter((m) => KNOWN_DISTRICTS[norm(m.city)])
    const cities = members.filter((m) => (m.city ?? '').trim() && !KNOWN_DISTRICTS[norm(m.city)])
    const hood = modeLabel(districts, cLat, cLng)
    let city = modeLabel(cities, cLat, cLng)
    // A known neighborhood names its OWN parent LGU — trust it over a member city
    // that disagrees, so a boundary site (e.g. a San Juan site pulled into a Cubao
    // cluster) can't yield an impossible "Cubao, San Juan". Cubao is in Quezon City.
    if (hood) city = KNOWN_DISTRICTS[norm(hood)] ?? city
    if (hood && city && norm(hood) !== norm(city)) return `${hood}, ${city}`
    return city || hood || ''
  }
  // One glow per cluster (raw centroid + resolved label).
  type Glow = { city: string; area: string | null; lat: number; lng: number; n: number; clients: Set<string> }
  const glows: Glow[] = clusters.map((c) => {
    const cLat = c.latSum / c.n
    const cLng = c.lngSum / c.n
    return { city: labelFor(c.members, cLat, cLng), area: c.area, lat: cLat, lng: cLng, n: c.n, clients: c.clients }
  })
  // Second pass — collapse near-duplicate glows that resolved to the SAME label in
  // the same region (e.g. Cubao's sites spilling past CLUSTER_RADIUS_KM into two
  // "Cubao, Quezon City" glows) into one, weighted by site count. Bounded by
  // MERGE_SAME_LABEL_KM so genuinely spread-out same-name coverage stays separate.
  // The restart-on-merge loop makes the collapse transitive (A↔B↔C → one glow).
  for (let changed = true; changed; ) {
    changed = false
    for (let i = 0; i < glows.length && !changed; i++) {
      for (let j = i + 1; j < glows.length; j++) {
        const a = glows[i]
        const b = glows[j]
        if (a.city && a.city === b.city && norm(a.area) === norm(b.area) && kmBetween(a.lat, a.lng, b.lat, b.lng) <= MERGE_SAME_LABEL_KM) {
          const total = a.n + b.n
          a.lat = (a.lat * a.n + b.lat * b.n) / total
          a.lng = (a.lng * a.n + b.lng * b.n) / total
          a.n = total
          for (const cl of b.clients) a.clients.add(cl)
          glows.splice(j, 1)
          changed = true
          break
        }
      }
    }
  }
  return glows
    .map((g) => ({ city: g.city, area: g.area, siteCount: g.n, lat: coarsenCoord(g.lat), lng: coarsenCoord(g.lng), clients: Array.from(g.clients).sort() }))
    .sort((a, b) => b.siteCount - a.siteCount || a.city.localeCompare(b.city))
}

export function publicConsentedClients(clients: ShowcaseClient[]): PublicConsentedClient[] {
  return clients.map((c) => ({ name: c.name, logoUrl: c.logoUrl, partnerSince: partnerYear(c.partnerSince), sectors: c.sectors }))
}

/** One active detachment, reduced to the fields the headline stats need. The
 *  full active set (incl. sites not yet geocoded) drives the stats, so "Active
 *  sites" is the true operational count, not just the mapped subset. */
export type ActiveSiteRef = { city: string | null; clientId: string | null }

export function buildPublicMapPayload(input: {
  pins: PublicSitePin[] // geocoded → city glows (the map markers)
  activeSites: ActiveSiteRef[] // ALL active detachments → headline stats (the few not-yet-geocoded ones are counted but unplotted)
  consentedClients: ShowcaseClient[] // already filtered to logo_public = true upstream
  guardsDeployed: number
  updatedAt: string
}): PublicMapPayload {
  const consentedIds = new Set(input.consentedClients.map((c) => c.id))
  const cities = aggregatePublicCities(input.pins, consentedIds)
  // Headline stats describe the whole active operation, not just the geocoded
  // glows. "clients" = total DISTINCT clients we actively serve (spec §4 "client
  // count"), NOT the consented-overlay subset — logo_public gates only the named
  // identity overlay (consentedClients), never these aggregate counts.
  const distinctCities = new Set(input.activeSites.map((s) => (s.city ?? '').trim()).filter(Boolean))
  const distinctClients = new Set(input.activeSites.map((s) => s.clientId).filter(Boolean) as string[])
  return {
    cities,
    stats: {
      sites: input.activeSites.length,
      cities: distinctCities.size,
      guardsDeployed: input.guardsDeployed,
      clients: distinctClients.size,
    },
    consentedClients: publicConsentedClients(input.consentedClients),
    updatedAt: input.updatedAt,
  }
}
