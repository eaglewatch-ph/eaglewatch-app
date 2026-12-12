// CI Email Coverage model — "which clients/detachments can a Critical
// Incident email actually reach?", computed with the SAME rule the send uses
// (resolveCiRecipients), so the report and the send can never disagree.
//
// Internal recipients (reporting SA + ops mailbox) deliberately never count as
// coverage: they are on every incident regardless, so counting them would make
// every row read as fine. Pure — no I/O; the loader feeds it plain rows.

import { resolveCiRecipients } from '@/lib/detachments/ci-recipients'
import { isLikelyValidEmail } from '@/lib/reports/incident-recipients'

export interface CoverageClientInput {
  id: string
  name: string
  client_email_recipients: string[] | null
  client_email_cc: string[] | null
  client_email_bcc: string[] | null
}
export interface CoverageSiteInput {
  id: string
  name: string
  status: string
  client_id: string | null
  email: string | null
  client_email_recipients: string[] | null
}
export interface CoverageIncidentInput {
  detachment_id: string | null
  created_at: string
}

export interface ClientCoverageRow {
  id: string
  name: string
  /** Any external address on file (recipients OR cc OR bcc). Invalid entries
   *  still count — "configured but broken" is a different problem than "never
   *  set up", and gets its own warning via `invalid`. */
  covered: boolean
  recipients: string[]
  cc: string[]
  bcc: string[]
  invalid: string[]
  activeSites: number
  /** Sites that resolve to an empty To list (not own, not inherited). */
  uncoveredSites: number
  sitesWithOwnList: number
  incidents: number
  incidentsAtUncovered: number
  lastIncidentAt: string | null
}

export interface SiteCoverageRow {
  id: string
  name: string
  status: string
  clientId: string | null
  clientName: string | null
  ownRecipients: string[]
  /** True when the effective list comes from the client-level default. */
  inherited: boolean
  effectiveRecipients: string[]
  detachmentEmail: string | null
  incidents: number
  lastIncidentAt: string | null
  toReachable: boolean
}

export interface CoverageStats {
  clientsCovered: number
  clientsTotal: number
  sitesReachable: number
  sitesTotal: number
  incidentsAtUncovered: number
  incidentsTotal: number
}

export type CoverageFilter = 'all' | 'missing' | 'covered'

const norm = (list: string[] | null | undefined): string[] =>
  (list ?? []).map((s) => s.trim()).filter(Boolean)

export function buildCoverage(
  clients: CoverageClientInput[],
  sites: CoverageSiteInput[],
  incidents: CoverageIncidentInput[],
): { clientRows: ClientCoverageRow[]; siteRows: SiteCoverageRow[]; stats: CoverageStats } {
  const clientById = new Map(clients.map((c) => [c.id, c]))

  // Incident rollup per detachment. Incidents whose detachment is gone (null
  // or not an active site) are excluded from every number — they cannot be
  // fixed by configuring anyone.
  //
  // "Latest" is decided with Date#getTime(), not string comparison: Postgres/
  // PostgREST can emit an exact-second timestamp (no fractional part) next to
  // a fractional one, and '.' sorts below digits, so a whole-second value can
  // lexicographically outrank a genuinely later fractional one. The raw
  // string is still what gets stored/returned — later tasks format it.
  const incByDet = new Map<string, { n: number; last: string }>()
  for (const i of incidents) {
    if (!i.detachment_id) continue
    const hit = incByDet.get(i.detachment_id)
    if (hit) {
      hit.n += 1
      if (new Date(i.created_at).getTime() > new Date(hit.last).getTime()) hit.last = i.created_at
    } else {
      incByDet.set(i.detachment_id, { n: 1, last: i.created_at })
    }
  }

  const siteRows: SiteCoverageRow[] = sites.map((s) => {
    const client = s.client_id ? clientById.get(s.client_id) : undefined
    const own = norm(s.client_email_recipients)
    const effective = resolveCiRecipients({
      site: s.client_email_recipients,
      client: client?.client_email_recipients,
    })
    const inc = incByDet.get(s.id)
    return {
      id: s.id,
      name: s.name,
      status: s.status,
      clientId: s.client_id,
      clientName: client?.name ?? null,
      ownRecipients: own,
      inherited: own.length === 0 && effective.length > 0,
      effectiveRecipients: effective,
      detachmentEmail: (s.email ?? '').trim() || null,
      incidents: inc?.n ?? 0,
      lastIncidentAt: inc?.last ?? null,
      toReachable: effective.length > 0,
    }
  })
  // Worst-first within the tab's default Missing filter: most incidents, then name.
  siteRows.sort((a, b) => b.incidents - a.incidents || a.name.localeCompare(b.name))

  const sitesByClient = new Map<string, SiteCoverageRow[]>()
  for (const s of siteRows) {
    if (!s.clientId) continue
    const list = sitesByClient.get(s.clientId)
    if (list) list.push(s)
    else sitesByClient.set(s.clientId, [s])
  }

  const clientRows: ClientCoverageRow[] = clients.map((c) => {
    const recipients = norm(c.client_email_recipients)
    const cc = norm(c.client_email_cc)
    const bcc = norm(c.client_email_bcc)
    const all = [...recipients, ...cc, ...bcc]
    const mySites = sitesByClient.get(c.id) ?? []
    const uncovered = mySites.filter((s) => !s.toReachable)
    let last: string | null = null
    for (const s of mySites) {
      // Numeric compare — see the WHY comment on incByDet above.
      if (s.lastIncidentAt && (!last || new Date(s.lastIncidentAt).getTime() > new Date(last).getTime())) {
        last = s.lastIncidentAt
      }
    }
    return {
      id: c.id,
      name: c.name,
      covered: all.length > 0,
      recipients, cc, bcc,
      invalid: all.filter((e) => !isLikelyValidEmail(e)),
      activeSites: mySites.length,
      uncoveredSites: uncovered.length,
      sitesWithOwnList: mySites.filter((s) => s.ownRecipients.length > 0).length,
      incidents: mySites.reduce((n, s) => n + s.incidents, 0),
      incidentsAtUncovered: uncovered.reduce((n, s) => n + s.incidents, 0),
      lastIncidentAt: last,
    }
  })
  clientRows.sort(
    (a, b) =>
      b.incidentsAtUncovered - a.incidentsAtUncovered ||
      b.uncoveredSites - a.uncoveredSites ||
      a.name.localeCompare(b.name),
  )

  // Site-scoped by design (mirrors sitesReachable/sitesTotal, which also
  // count orphans): incidentsTotal/incidentsAtUncovered sum ALL siteRows,
  // including client_id-less orphan sites, so this total can exceed what the
  // client table's rows add up to. That gap is always reachable — the Sites
  // tab renders orphan rows even though no client row can claim them.
  const stats: CoverageStats = {
    clientsCovered: clientRows.filter((r) => r.covered).length,
    clientsTotal: clientRows.length,
    sitesReachable: siteRows.filter((r) => r.toReachable).length,
    sitesTotal: siteRows.length,
    incidentsAtUncovered: siteRows.filter((r) => !r.toReachable).reduce((n, s) => n + s.incidents, 0),
    incidentsTotal: siteRows.reduce((n, s) => n + s.incidents, 0),
  }

  return { clientRows, siteRows, stats }
}

// ── Filters — shared by the client component and the CSV export route, so the
//    downloaded file always matches what the screen can show. ────────────────

const matches = (q: string, ...hay: (string | null)[]) =>
  q === '' || hay.some((h) => (h ?? '').toLowerCase().includes(q.toLowerCase()))

// `cov` is typed `CoverageFilter | string` on purpose — it's a URL-query
// boundary. Task 7's CSV export route reads `?cov=` straight off
// `URLSearchParams` with no validation before passing it here, so anything
// can arrive: '', a wrong-case 'Missing', a typo, garbage. Without
// normalizing, `(f.cov === 'covered') === r.covered` evaluates to
// `false === r.covered` for every one of those — silently filtering to
// uncovered-only instead of "no filter", so a malformed/bookmarked link
// would download a CSV of only-uncovered rows while the screen shows
// something else. Do NOT "simplify" this away — treat anything that isn't
// exactly 'covered' or 'missing' as 'all'.
const normalizeCov = (cov: CoverageFilter | string): CoverageFilter =>
  cov === 'covered' || cov === 'missing' ? cov : 'all'

export function filterClientRows(
  rows: ClientCoverageRow[],
  f: { cov: CoverageFilter | string; q: string },
): ClientCoverageRow[] {
  const cov = normalizeCov(f.cov)
  return rows.filter(
    (r) =>
      (cov === 'all' || (cov === 'covered') === r.covered) &&
      matches(f.q, r.name),
  )
}

export function filterSiteRows(
  rows: SiteCoverageRow[],
  f: { cov: CoverageFilter | string; q: string; client: string },
): SiteCoverageRow[] {
  const cov = normalizeCov(f.cov)
  return rows.filter(
    (r) =>
      (cov === 'all' || (cov === 'covered') === r.toReachable) &&
      (f.client === '' || r.clientId === f.client) &&
      matches(f.q, r.name, r.clientName),
  )
}
