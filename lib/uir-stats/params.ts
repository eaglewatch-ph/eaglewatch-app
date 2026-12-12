// lib/uir-stats/params.ts
// URL state for the UIR Statistics page (spec §4). Pure; safe in client and server code.
import { addDaysPHT } from '@/lib/datetime/pht'
import { MCDO_CLIENT_NAME } from '@/lib/mcdo-stores/constants'
import {
  UIR_STATUSES, RISK_KEYS, type UirStatus, type RiskKey, type GroupBy, type Basis, type StatsScope,
} from './types'

/**
 * The statuses a page basis can express.
 *
 * A pending report has no decision date, so on the `decided` basis it is not in the
 * cohort at all — `parseUirStatsParams` drops it from the status set and
 * `serializeUirStatsParams` computes "all statuses" the same way. Named here because a
 * third caller needs the rule: the period card's status split must not offer a segment
 * whose filter the page basis would throw away (lib/uir-stats/period-bars.ts).
 */
export function allowedStatuses(basis: Basis): UirStatus[] {
  return basis === 'decided' ? UIR_STATUSES.filter((s) => s !== 'pending') : [...UIR_STATUSES]
}

export type UirStatsParams = {
  from: string
  to: string
  by: GroupBy
  basis: Basis
  cmp: boolean
  status: UirStatus[]
  risk: RiskKey[] | null
  client: string | null
  area: string | null
  city: string | null
  region: string | null
  pc: string | null
  det: string | null
  store: string | null
  sa: string | null
  guard: string | null
  reviewer: string | null
  type: string[] | null
  agency: boolean | null
  ctrl: boolean | null
  photos: boolean | null
  gps: boolean | null
  /** Incident hour in PHT, 0-23. Drill-only (no filter-bar control); set by the heatmap. */
  hour: number | null
  /** ISO weekday 1 (Mon) .. 7 (Sun) of the incident time. Drill-only. */
  dow: number | null
  /**
   * "The site has no Security Assistant on record" — `sa_id is null` on the site
   * dimension, the same expression `data_quality.sites_without_sa` counts. Tri-state
   * like agency/ctrl/photos/gps: `null` is no restriction. Drill-only (no filter-bar
   * control); the Notable Changes "unassigned" line is the one thing that sets it, and
   * without it that line's drill lost the restriction it is ABOUT and opened every
   * pending UIR in the window (5 claimed, 124 opened — prod, 2026-09-14).
   */
  nosa: boolean | null
  tbl: string[]
}

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/
const GROUP_BYS: GroupBy[] = ['day', 'week', 'month']
const BASES: Basis[] = ['incident', 'submitted', 'decided']

function daysBetween(from: string, to: string): number {
  return Math.round((Date.parse(`${to}T12:00:00Z`) - Date.parse(`${from}T12:00:00Z`)) / 86_400_000)
}

export function defaultRange(today: string): { from: string; to: string } {
  return { from: addDaysPHT(today, -29), to: today }
}

export function autoGroupBy(from: string, to: string): GroupBy {
  const days = daysBetween(from, to) + 1
  if (days <= 45) return 'day'
  if (days <= 183) return 'week'
  return 'month'
}

export function previousWindow(from: string, to: string): { from: string; to: string } {
  const days = daysBetween(from, to) + 1
  return { from: addDaysPHT(from, -days), to: addDaysPHT(from, -1) }
}

function csv<T extends string>(raw: string | null, allowed: readonly T[]): T[] | null {
  if (!raw) return null
  const out = raw.split(',').map((s) => s.trim()).filter((s): s is T => (allowed as readonly string[]).includes(s))
  return out.length ? out : null
}
function str(raw: string | null): string | null {
  const v = (raw ?? '').trim()
  return v ? v : null
}
function tri(raw: string | null): boolean | null {
  if (raw === '1') return true
  if (raw === '0') return false
  return null
}
function intIn(raw: string | null, min: number, max: number): number | null {
  if (raw === null || raw === '') return null
  const n = Number(raw)
  return Number.isInteger(n) && n >= min && n <= max ? n : null
}

export function parseUirStatsParams(sp: URLSearchParams, today: string): UirStatsParams {
  const def = defaultRange(today)
  let from = sp.get('from') ?? ''
  let to = sp.get('to') ?? ''
  if (!DATE_RE.test(from) || !DATE_RE.test(to) || from > to) { from = def.from; to = def.to }
  const byRaw = sp.get('by') as GroupBy | null
  const by = byRaw && GROUP_BYS.includes(byRaw) ? byRaw : autoGroupBy(from, to)
  const basisRaw = sp.get('basis') as Basis | null
  const basis = basisRaw && BASES.includes(basisRaw) ? basisRaw : 'incident'
  let status = csv(sp.get('status'), UIR_STATUSES) ?? [...UIR_STATUSES]
  if (basis === 'decided') status = status.filter((s) => s !== 'pending')
  const typeRaw = sp.get('type')
  const type = typeRaw ? typeRaw.split(',').map((s) => s.trim()).filter(Boolean) : null
  const tblRaw = sp.get('tbl')
  return {
    from, to, by, basis,
    cmp: sp.get('cmp') === '1',
    status,
    risk: csv(sp.get('risk'), RISK_KEYS),
    client: str(sp.get('client')), area: str(sp.get('area')), city: str(sp.get('city')),
    region: str(sp.get('region')), pc: str(sp.get('pc')), det: str(sp.get('det')), store: str(sp.get('store')),
    sa: str(sp.get('sa')), guard: str(sp.get('guard')), reviewer: str(sp.get('reviewer')),
    type: type && type.length ? type : null,
    agency: tri(sp.get('agency')), ctrl: tri(sp.get('ctrl')), photos: tri(sp.get('photos')),
    gps: tri(sp.get('gps')), nosa: tri(sp.get('nosa')),
    hour: intIn(sp.get('hour'), 0, 23),
    dow: intIn(sp.get('dow'), 1, 7),
    tbl: tblRaw ? tblRaw.split(',').filter(Boolean) : [],
  }
}

export function serializeUirStatsParams(p: UirStatsParams, today: string): URLSearchParams {
  const sp = new URLSearchParams()
  const def = defaultRange(today)
  if (p.from !== def.from || p.to !== def.to) { sp.set('from', p.from); sp.set('to', p.to) }
  if (p.by !== autoGroupBy(p.from, p.to)) sp.set('by', p.by)
  if (p.basis !== 'incident') sp.set('basis', p.basis)
  if (p.cmp) sp.set('cmp', '1')
  const allStatuses = allowedStatuses(p.basis)
  if (p.status.join(',') !== allStatuses.join(',')) sp.set('status', p.status.join(','))
  if (p.risk) sp.set('risk', p.risk.join(','))
  for (const k of ['client', 'area', 'city', 'region', 'pc', 'det', 'store', 'sa', 'guard', 'reviewer'] as const) {
    if (p[k]) sp.set(k, p[k] as string)
  }
  if (p.type) sp.set('type', p.type.join(','))
  for (const k of ['agency', 'ctrl', 'photos', 'gps', 'nosa'] as const) {
    if (p[k] !== null) sp.set(k, p[k] ? '1' : '0')
  }
  if (p.hour !== null) sp.set('hour', String(p.hour))
  if (p.dow !== null) sp.set('dow', String(p.dow))
  if (p.tbl.length) sp.set('tbl', p.tbl.join(','))
  return sp
}

/** The jsonb argument for public.uir_stats / uir_stats_rows. Scope arrays only when scoped. */
export function toRpcInput(p: UirStatsParams, scope: StatsScope, opts?: { includeReviewers?: boolean; keys?: readonly string[] }): Record<string, unknown> {
  const out: Record<string, unknown> = { from: p.from, to: p.to, by: p.by, basis: p.basis, status: p.status }
  if (p.risk) out.risk = p.risk
  if (p.type) out.type = p.type
  for (const k of ['client', 'area', 'city', 'region', 'pc', 'det', 'store', 'sa', 'guard'] as const) {
    if (p[k]) out[k] = p[k]
  }
  // The reviewer DIMENSION is admin-only (spec §3), and that has to hold at the data
  // boundary, not just in the UI. StatsFilterBar already renders the Reviewer select
  // behind `isAdmin`, but the parameter survives in the URL: an SA who types
  // `?reviewer=<uuid>` had it forwarded here and applied, narrowing their own figures
  // by a reviewer they are not entitled to ask about. Gate the FILTER on the same
  // server-resolved flag that gates the reviewer TABLE below, so one role decision
  // covers both and the page, the server action and the export route inherit it.
  //
  // This is now the OUTER of two gates, not the only one. `uir_stats`,
  // `uir_stats_base` and `uir_stats_reviewers` are EXECUTE-granted to
  // `authenticated`, so anything decided only here is decided only for callers who
  // come through the app: migration 20260918150000 makes each function read the
  // CALLER'S OWN roles, and this flag can narrow that but never widen it.
  if (p.reviewer && opts?.includeReviewers) out.reviewer = p.reviewer
  for (const k of ['agency', 'ctrl', 'photos', 'gps', 'nosa'] as const) {
    if (p[k] !== null) out[k] = p[k]
  }
  if (p.hour !== null) out.hour = p.hour
  if (p.dow !== null) out.dow = p.dow
  if (scope.storeIds !== null || scope.detachmentIds !== null) {
    out.store_ids = scope.storeIds ?? []
    out.detachment_ids = scope.detachmentIds ?? []
  }
  // Reviewer NAMES are admin-only (spec §6). Set by the SERVER after it has
  // resolved the caller's role — never parsed from the URL, or an SA could ask
  // for it by typing it. Absent rather than `false` when not asked for, so the
  // existing toEqual assertions on this object's exact shape keep passing.
  if (opts?.includeReviewers) out.include_reviewers = true
  // Tiered loading (20260909110000): name the top-level keys this call actually needs
  // and uir_stats builds only those. Absent means every key, which is what the export
  // routes want. Sorted so two requests for the same set produce the same input object.
  if (opts?.keys && opts.keys.length) out.keys = [...opts.keys].sort()
  return out
}

function monthBounds(ym: string): { from: string; to: string } {
  const [y, m] = ym.split('-').map(Number)
  const last = new Date(Date.UTC(y, m, 0)).getUTCDate()
  return { from: `${ym}-01`, to: `${ym}-${String(last).padStart(2, '0')}` }
}

/**
 * A one-click filter set for the page (spec §4).
 *
 * `params()` cannot return `client`, and that is the point. `UirStatsParams.client`
 * is a `clients.id` UUID — it is what goes in the URL, what `toRpcInput` forwards
 * and what `uir_stats` casts with `::uuid`. The McDo preset used to put the literal
 * string `'McDonalds'` in that field and rely on one `=== 'McDonalds'` comparison in
 * the page to swap it for an id before anything cast it. The type signature said
 * "client id" while the value was a display name, so nothing stopped the other
 * repair — pasting the real uuid in — which would have identified the right row on
 * production and the WRONG row (or none) on every other database, because
 * `supabase/seed/*.sql` create McDonald's with a fresh uuid each reset.
 *
 * So the client a preset is ABOUT is named here, in `clientName`, and resolved
 * per-database by `presetParams` below. `Omit<…, 'client'>` makes the old shape
 * unrepresentable rather than merely discouraged.
 */
export type UirStatsPreset = {
  id: string
  label: string
  /** `clients.name` of the client this preset reports on; resolved to an id per database. */
  clientName?: string
  params: (today: string) => Partial<Omit<UirStatsParams, 'client'>>
}

export const PRESETS: UirStatsPreset[] = [
  {
    id: 'mcdo-monthly', label: 'McDo monthly client report', clientName: MCDO_CLIENT_NAME,
    params: (today) => {
      const prev = addDaysPHT(today.slice(0, 7) + '-01', -1).slice(0, 7)
      return { ...monthBounds(prev), by: 'month', status: ['approved'], cmp: true }
    },
  },
  {
    id: 'my-backlog', label: 'My pending backlog',
    params: (today) => ({ from: addDaysPHT(today, -89), to: today, status: ['pending'], basis: 'submitted', by: 'week' }),
  },
  {
    id: 'this-month', label: 'This month, all clients',
    params: (today) => ({ from: today.slice(0, 7) + '-01', to: today, by: 'day' }),
  },
]

/**
 * Expand a preset into the full params the URL carries, resolving `clientName`
 * against THIS database's clients.
 *
 * A preset's own fields win over the defaults and nothing else is inherited, so
 * `?preset=…` always lands on the same report whatever the visitor had filtered
 * before. `clientName` that this database has no row for resolves to `null` — the
 * report then covers every client, which is the pre-existing behaviour and the
 * reason `presetParams` is unit-tested against a clients list rather than trusted.
 */
export function presetParams(
  preset: UirStatsPreset,
  today: string,
  clients: readonly { id: string; name: string }[],
): UirStatsParams {
  const base = parseUirStatsParams(new URLSearchParams(), today)
  const client = preset.clientName
    ? clients.find((c) => c.name === preset.clientName)?.id ?? null
    : null
  return { ...base, ...preset.params(today), client }
}
