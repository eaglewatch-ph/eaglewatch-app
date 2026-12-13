// Pure transforms for the detachment map. NO 'use server' — client-safe, unit-tested.
import type { DetachmentStatus } from '@/types/master-lists'
import type { CoverageHealth } from '@/lib/detachments/coverage'
import { formatHeadcountFill } from '../command-drawer-helpers'

export type MapRow = {
  id: string
  name: string
  status: DetachmentStatus
  detachment_id: string | null
  client_id: string | null
  client_name: string | null
  city: string | null
  area: string | null
  contact_number: string | null
  latitude: number | null
  longitude: number | null
  geocode_precision: string | null
  geocode_source: string | null
  geocode_stale: boolean | null
  dc_name: string | null
  dc_contact: string | null
  dc_employee_id: string | null
  health: CoverageHealth | null
  authorized: number | null
  on_duty: number | null
  /** ISO timestamp of the last drift reconciliation; null = never reconciled. */
  drift_reconciled_at: string | null
  /** The main a 'pooled' sub points at. Meaningful ONLY when health === 'pooled' (a non-pooled row may carry a stale value). */
  pooled_into_detachment_id: string | null
  /** The main's name, filled by the map loader (map-actions.ts) — plain data so the client can render it. */
  pooled_into_name: string | null
}

export type PinRecord = {
  id: string
  name: string
  status: DetachmentStatus
  detachmentId: string | null
  clientId: string | null
  clientName: string | null
  city: string | null
  area: string | null
  contactNumber: string | null
  lat: number
  lng: number
  approximate: boolean
  precision: string | null
  source: string | null
  color: string
  dcName: string | null
  dcContact: string | null
  dcEmployeeId: string | null
  health: CoverageHealth
  authorized: number
  onDuty: number
  /** Set only when health === 'pooled' (this site is a sub: its verdict sits on the main). */
  pooledIntoId: string | null
  pooledIntoName: string | null
}

// Detachment TYPE colors (emerald = operational, indigo = single-post). The single-pin
// color map AND the cluster donut both encode TYPE with these — kept as its own const so
// that when P3 flips PIN colour to coverage-health, the donut keeps splitting by type.
const TYPE_COLOR: Record<'operational' | 'single_post', string> = {
  operational: '#10b981', // emerald
  single_post: '#6366f1', // indigo
}
// Detachment-status pin colors. lib/employee-status-tone.ts has NO detachment-status
// entries, so the map owns this small map. (P3 replaces this with coverage-health.)
const STATUS_COLOR: Record<string, string> = { ...TYPE_COLOR }
// Accepts a plain string (not DetachmentStatus) on purpose: a defensive fallback
// for any unexpected/legacy status value coming off the DB, not just the union.
export function detachmentStatusPinColor(status: string): string {
  return STATUS_COLOR[status] ?? '#64748b' // slate fallback
}

// Coverage-health pin colours (P3). Pin FILL encodes health; shape + cluster donut
// still encode TYPE (do NOT route the donut through this).
const HEALTH_COLOR: Record<CoverageHealth, string> = {
  green: '#16a34a', amber: '#f59e0b', red: '#dc2626', grey: '#94a3b8', pooled: '#818cf8',
}
export function coverageHealthPinColor(health: string | null): string {
  return (health && HEALTH_COLOR[health as CoverageHealth]) || HEALTH_COLOR.grey
}

// Pale worst-case health tints (Tailwind-100 level) — the cluster donut's centre
// disc AND the command-drawer headcount card share this so a drawer card tint can
// never disagree with the pin/cluster colour. Strong fills stay in HEALTH_COLOR.
export const HEALTH_TINT: Record<CoverageHealth, string> = {
  red: '#fee2e2', amber: '#fef3c7', green: '#dcfce7', grey: '#f1f5f9', pooled: '#eef2ff',
}

export function isApproximate(precision: string | null): boolean {
  return precision === 'approximate'
}

// Human-readable location provenance for the pin popup. Pin FILL still encodes
// coverage-health (the P3 design) — this surfaces geocode quality/source as a
// popup fact instead of hijacking the colour. Returns null when there's nothing
// useful to say (no coords / failed).
function sourceWord(source: string | null): string {
  return source === 'places' ? 'Places' : source === 'manual' ? 'manual pin' : 'address'
}
export function locationProvenance(precision: string | null, source: string | null): string | null {
  if (precision === 'manual' || source === 'manual') return 'Manual pin'
  if (precision === 'rooftop' || precision === 'range') return `Precise · via ${sourceWord(source)}`
  if (precision === 'approximate') return 'Approximate (city-level) · needs check'
  return null
}

// Returns null for rows with no coordinates — those belong in the unmapped list.
export function toPinRecord(r: MapRow): PinRecord | null {
  if (typeof r.latitude !== 'number' || typeof r.longitude !== 'number') return null
  const health = (r.health ?? 'grey') as CoverageHealth
  // Trust the pooled-into columns ONLY for a pooled row: a non-pooled row may carry a stale value after a code revert.
  const pooled = health === 'pooled'
  return {
    id: r.id, name: r.name, status: r.status, detachmentId: r.detachment_id,
    clientId: r.client_id,
    clientName: r.client_name, city: r.city, area: r.area, contactNumber: r.contact_number,
    lat: r.latitude, lng: r.longitude,
    approximate: isApproximate(r.geocode_precision),
    precision: r.geocode_precision, source: r.geocode_source,
    color: coverageHealthPinColor(health),
    dcName: r.dc_name, dcContact: r.dc_contact, dcEmployeeId: r.dc_employee_id,
    health, authorized: r.authorized ?? 0, onDuty: r.on_duty ?? 0,
    pooledIntoId: pooled ? r.pooled_into_detachment_id : null,
    pooledIntoName: pooled ? r.pooled_into_name : null,
  }
}

/** The on-duty/authorized figures a map pin may carry for its hover tooltip and always-on label. A pooled sub has NONE:
 *  it never shows a verdict (spec §4/§8, D11) and its guards are already inside its main's pool total, so any sum over
 *  pins (radius "guards in radius") must not add them again. */
export function lensCoverage(p: Pick<PinRecord, 'health' | 'onDuty' | 'authorized'>): { onDuty: number; authorized: number } | undefined {
  return p.health === 'pooled' ? undefined : { onDuty: p.onDuty, authorized: p.authorized }
}

export type DonutArc = { key: 'operational' | 'single_post'; color: string; len: number; offset: number }
export function clusterDonutArcs(counts: { operational: number; single_post: number }, circumference: number): DonutArc[] {
  const total = counts.operational + counts.single_post
  if (total === 0) return []
  const order: Array<['operational' | 'single_post', string]> = [['operational', TYPE_COLOR.operational], ['single_post', TYPE_COLOR.single_post]]
  const arcs: DonutArc[] = []
  let acc = 0
  for (const [key, color] of order) {
    const len = (counts[key] / total) * circumference
    if (len > 0) arcs.push({ key, color, len, offset: -acc })
    acc += len
  }
  return arcs
}

// Cluster health aggregation (P3 cluster-tint). Worst-case severity over a
// cluster's children — red ▸ amber ▸ green ▸ grey (grey = no data, least
// alarming) — plus the red/amber counts that drive the corner badge + tooltip.
// Pure presentation-agnostic logic, so it lives beside clusterDonutArcs.
export type ClusterHealthSummary = { worst: CoverageHealth; redCount: number; amberCount: number }
export function clusterHealthSummary(healths: (string | null | undefined)[]): ClusterHealthSummary {
  let redCount = 0
  let amberCount = 0
  let hasGreen = false
  for (const h of healths) {
    if (h === 'red') redCount++
    else if (h === 'amber') amberCount++
    else if (h === 'green') hasGreen = true
    // anything else (grey / null / undefined / unknown) counts as grey — no throw
  }
  const worst: CoverageHealth = redCount > 0 ? 'red' : amberCount > 0 ? 'amber' : hasGreen ? 'green' : 'grey'
  return { worst, redCount, amberCount }
}

export type PopupFacts = {
  title: string
  subtitle: string
  rows: Array<[string, string]>
  approximate: boolean
}
export type MarkerShape = 'teardrop' | 'diamond'
export function markerShapeForStatus(status: string): MarkerShape {
  return status === 'single_post' ? 'diamond' : 'teardrop'
}

export function popupFacts(p: PinRecord): PopupFacts {
  const subtitle = [p.clientName, p.city, p.area].filter((x): x is string => !!x && x.trim() !== '').join(' · ')
  const rows: Array<[string, string]> = []
  // A sub never shows a verdict of its own: the pool's verdict sits on its main (spec §4/§8).
  if (p.health === 'pooled') rows.push(['Coverage', `Pooled with ${p.pooledIntoName ?? 'its main detachment'}`])
  else if (p.authorized > 0) rows.push(['Coverage', formatHeadcountFill(p.onDuty, p.authorized).text])
  if (p.detachmentId) rows.push(['Det. ID', p.detachmentId])
  if (p.dcName) rows.push(['Commander', p.dcName])
  if (p.dcContact) rows.push(['Contact', p.dcContact])
  const provenance = locationProvenance(p.precision, p.source)
  if (provenance) rows.push(['Location', provenance])
  return { title: p.name, subtitle, rows, approximate: p.approximate }
}

// ── Loader-side raw-row transform (PR1 single-query rewrite) ────────────────
// The map loader fetches commander + coverage-health as PostgREST embeds on
// its ONE main query. The embed SHAPE depends on FK uniqueness:
// — detachment_coverage_health: OBJECT or null (detachment_id IS that table's
//   PK → PostgREST one-to-one detection; the array arm of the union is kept
//   for safety but won't occur against this schema).
// — detachment_supervisors: ARRAY (no unique constraint on detachment_id
//   alone — a site can have several supervisor rows).
// — clients: OBJECT or null (many-to-one FK).
// firstEmbed normalizes all three shapes uniformly, so the transform never
// cares which form arrived.

export type EmbeddedCommander = {
  position: string | null
  employees: { id: string | null; full_name: string | null; contact_number: string | null } | null
}
export type EmbeddedHealth = {
  health: string | null
  authorized: number | null
  on_duty: number | null
  computed_at: string | null
  pooled_into_detachment_id: string | null
}
export type RawDetachmentMapRow = {
  id: string; name: string; status: string; detachment_id: string | null
  client_id: string | null
  clients: { name: string | null } | { name: string | null }[] | null
  city: string | null; area: string | null; contact_number: string | null
  latitude: number | null; longitude: number | null
  geocode_precision: string | null; geocode_source: string | null; geocode_stale: boolean | null
  detachment_coverage_health: EmbeddedHealth | EmbeddedHealth[] | null
  detachment_supervisors: EmbeddedCommander | EmbeddedCommander[] | null
  duty_ds_start: string | null; duty_ds_end: string | null
  duty_ns_start: string | null; duty_ns_end: string | null
  shift_cutoff_time: string | null
  drift_reconciled_at: string | null
}

export function firstEmbed<T>(v: T | T[] | null | undefined): T | null {
  if (v == null) return null
  return Array.isArray(v) ? (v[0] ?? null) : v
}

export function rawDetachmentToMapRow(r: RawDetachmentMapRow): MapRow {
  const dc = firstEmbed(r.detachment_supervisors)
  const h = firstEmbed(r.detachment_coverage_health)
  return {
    id: r.id, name: r.name, status: r.status as MapRow['status'], detachment_id: r.detachment_id,
    client_id: r.client_id,
    client_name: firstEmbed(r.clients)?.name ?? null,
    city: r.city, area: r.area, contact_number: r.contact_number,
    latitude: r.latitude, longitude: r.longitude,
    geocode_precision: r.geocode_precision, geocode_source: r.geocode_source, geocode_stale: r.geocode_stale ?? null,
    dc_name: dc?.employees?.full_name ?? null, dc_contact: dc?.employees?.contact_number ?? null,
    dc_employee_id: dc?.employees?.id ?? null,
    health: (h?.health ?? null) as MapRow['health'],
    authorized: h?.authorized ?? null,
    on_duty: h?.on_duty ?? null,
    drift_reconciled_at: r.drift_reconciled_at ?? null,
    pooled_into_detachment_id: h?.pooled_into_detachment_id ?? null,
    pooled_into_name: null, // filled by the loader (map-actions.ts) from the loaded rows / a small names read
  }
}

// Max computed_at across the embedded health rows — the "Coverage as of" stamp
// (and the cluster group's remount key in DetachmentMap).
export function latestComputedAt(rows: RawDetachmentMapRow[]): string | null {
  let latest: string | null = null
  for (const r of rows) {
    const c = firstEmbed(r.detachment_coverage_health)?.computed_at ?? null
    if (c && (!latest || c > latest)) latest = c
  }
  return latest
}
