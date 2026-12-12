// lib/ci-stats/params.ts
// URL state for the Critical Incident Statistics page (spec §4). Pure.
import { addDaysPHT } from '@/lib/datetime/pht'
import { MCDO_CLIENT_NAME } from '@/lib/mcdo-stores/constants'
import { STAGES, RISK_KEYS, CCTV_FILTERS, type Stage, type RiskKey, type GroupBy, type Basis, type CctvFilter, type Targets } from './types'

export type CiStatsParams = {
  from: string; to: string; by: GroupBy; basis: Basis; cmp: boolean
  stage: Stage[]; risk: RiskKey[] | null; crit: [number, number]
  /** null = McDonald's (default), 'all' = every client, otherwise a client uuid */
  client: string | null
  area: string | null; city: string | null; region: string | null; pc: string | null; det: string | null
  sa: string | null; owner: string | null; resolver: string | null
  type: string[] | null; cctv: CctvFilter | null; photos: boolean | null; video: boolean | null
  /**
   * The three report-quality flags that had no filter behind them until
   * 20260915150000, so three of the six gauges could not do what their own hint said.
   * `false` is the actionable side of each — the reports MISSING the evidence — which
   * is the side `photos` and `video` were already used for.
   */
  gps: boolean | null; timeSpent: boolean | null; filed24: boolean | null
  /**
   * Hour (0-23) and ISO weekday (1 = Monday) of the incident, in PHT. Set only by a
   * drill off the When section, never by the filter bar: they exist so an hour x day
   * cell and a weekday bar can open the incidents behind them, which is what UIR's
   * equivalents have always done.
   */
  hour: number | null; dow: number | null
  /**
   * A PHT date meaning "still open at 00:00 on this date" — i.e. the pile as it stood at
   * the END of the day before. Not a window: it is the only way to express what the flow
   * card's "Open at end" bars count, because `stage` is the stage a case is in NOW and a
   * case open at the end of August may well be resolved today. Null on every ordinary
   * view; set only by a drill onto that series. See migration 20260914153000.
   */
  openAsOf: string | null
  tbl: string[]
}

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/
const GROUP_BYS: GroupBy[] = ['day', 'week', 'month']
const BASES: Basis[] = ['incident', 'filed', 'resolved', 'emailed']
const PLACE_KEYS = ['area', 'city', 'region', 'pc', 'det', 'sa', 'owner', 'resolver'] as const

function daysBetween(from: string, to: string): number {
  return Math.round((Date.parse(`${to}T12:00:00Z`) - Date.parse(`${from}T12:00:00Z`)) / 86_400_000)
}
export function defaultRange(today: string): { from: string; to: string } {
  return { from: addDaysPHT(today, -89), to: today }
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
/** Stages a basis allows: resolved → resolved+emailed, emailed → emailed (spec §4). */
export function allowedStages(basis: Basis): Stage[] {
  if (basis === 'resolved') return ['resolved', 'emailed']
  if (basis === 'emailed') return ['emailed']
  return [...STAGES]
}

function csv<T extends string>(raw: string | null, allowed: readonly T[]): T[] | null {
  if (!raw) return null
  const out = raw.split(',').map((s) => s.trim()).filter((s): s is T => (allowed as readonly string[]).includes(s))
  return out.length ? out : null
}
function str(raw: string | null): string | null { const v = (raw ?? '').trim(); return v ? v : null }
function tri(raw: string | null): boolean | null { return raw === '1' ? true : raw === '0' ? false : null }
/** A whole number in [lo, hi], or null. Anything else is dropped rather than passed to
 *  the RPC's ::int cast — a junk `?hour=x` must not 500 the page. */
function intIn(raw: string | null, lo: number, hi: number): number | null {
  if (raw === null || !/^-?\d+$/.test(raw.trim())) return null
  const n = Number(raw)
  return n >= lo && n <= hi ? n : null
}
function critRange(raw: string | null): [number, number] {
  const m = /^(\d{1,2})-(\d{1,2})$/.exec(raw ?? '')
  if (!m) return [1, 10]
  const lo = Number(m[1]), hi = Number(m[2])
  return lo >= 1 && hi <= 10 && lo <= hi ? [lo, hi] : [1, 10]
}

export function parseCiStatsParams(sp: URLSearchParams, today: string): CiStatsParams {
  const def = defaultRange(today)
  let from = sp.get('from') ?? '', to = sp.get('to') ?? ''
  if (!DATE_RE.test(from) || !DATE_RE.test(to) || from > to) { from = def.from; to = def.to }
  const byRaw = sp.get('by') as GroupBy | null
  const by = byRaw && GROUP_BYS.includes(byRaw) ? byRaw : autoGroupBy(from, to)
  const basisRaw = sp.get('basis') as Basis | null
  const basis = basisRaw && BASES.includes(basisRaw) ? basisRaw : 'incident'
  const allowed = allowedStages(basis)
  const stage = (csv(sp.get('stage'), STAGES) ?? allowed).filter((s) => allowed.includes(s))
  const typeRaw = sp.get('type')
  const type = typeRaw ? typeRaw.split(',').map((s) => s.trim()).filter(Boolean) : null
  const cctvRaw = sp.get('cctv') as CctvFilter | null
  const tblRaw = sp.get('tbl')
  return {
    from, to, by, basis, cmp: sp.get('cmp') === '1',
    stage: stage.length ? stage : allowed, risk: csv(sp.get('risk'), RISK_KEYS), crit: critRange(sp.get('crit')),
    client: str(sp.get('client')),
    area: str(sp.get('area')), city: str(sp.get('city')), region: str(sp.get('region')), pc: str(sp.get('pc')), det: str(sp.get('det')),
    sa: str(sp.get('sa')), owner: str(sp.get('owner')), resolver: str(sp.get('resolver')),
    type: type && type.length ? type : null,
    cctv: cctvRaw && (CCTV_FILTERS as readonly string[]).includes(cctvRaw) ? cctvRaw : null,
    photos: tri(sp.get('photos')), video: tri(sp.get('video')),
    gps: tri(sp.get('gps')), timeSpent: tri(sp.get('time_spent')), filed24: tri(sp.get('filed24')),
    hour: intIn(sp.get('hour'), 0, 23), dow: intIn(sp.get('dow'), 1, 7),
    // Validated as a date like every other date here — a junk value must not reach the
    // RPC's ::date cast, which would 500 the whole page rather than one card.
    openAsOf: DATE_RE.test(sp.get('open_as_of') ?? '') ? sp.get('open_as_of') : null,
    tbl: tblRaw ? tblRaw.split(',').filter(Boolean) : [],
  }
}

/** `owner=me` (the owner-digest notification's deep link, render-personal.ts) resolves
 *  to the viewer's own profile id. Shared by every server surface that reads
 *  parseCiStatsParams() output before it reaches the RPC — stats/actions.ts,
 *  stats/page.tsx and the export route all call this instead of re-implementing
 *  the substitution (a route that skips it 500s: ci_stats casts owner ::uuid and
 *  "me" is not one — a coordinator-caught gap, see the AMENDMENTS D18 followup).
 *  Only the literal string "me" is rewritten; any other value (null, a real uuid,
 *  junk) passes through untouched — returned as the SAME object (no `{ ...p }`
 *  spread) rather than a copy, simply because there is nothing to change. */
export function resolveOwnerMe(p: CiStatsParams, userId: string): CiStatsParams {
  return p.owner === 'me' ? { ...p, owner: userId } : p
}

export function serializeCiStatsParams(p: CiStatsParams, today: string): URLSearchParams {
  const sp = new URLSearchParams()
  const def = defaultRange(today)
  if (p.from !== def.from || p.to !== def.to) { sp.set('from', p.from); sp.set('to', p.to) }
  if (p.by !== autoGroupBy(p.from, p.to)) sp.set('by', p.by)
  if (p.basis !== 'incident') sp.set('basis', p.basis)
  if (p.cmp) sp.set('cmp', '1')
  if (p.stage.join(',') !== allowedStages(p.basis).join(',')) sp.set('stage', p.stage.join(','))
  if (p.risk) sp.set('risk', p.risk.join(','))
  if (p.crit[0] !== 1 || p.crit[1] !== 10) sp.set('crit', `${p.crit[0]}-${p.crit[1]}`)
  if (p.client) sp.set('client', p.client)
  for (const k of PLACE_KEYS) if (p[k]) sp.set(k, p[k] as string)
  if (p.type) sp.set('type', p.type.join(','))
  if (p.cctv) sp.set('cctv', p.cctv)
  if (p.photos !== null) sp.set('photos', p.photos ? '1' : '0')
  if (p.video !== null) sp.set('video', p.video ? '1' : '0')
  if (p.gps !== null) sp.set('gps', p.gps ? '1' : '0')
  if (p.timeSpent !== null) sp.set('time_spent', p.timeSpent ? '1' : '0')
  if (p.filed24 !== null) sp.set('filed24', p.filed24 ? '1' : '0')
  // 0 is a real hour and 0 is falsy — these two are the reason every emitter here is
  // written against null rather than truthiness.
  if (p.hour !== null) sp.set('hour', String(p.hour))
  if (p.dow !== null) sp.set('dow', String(p.dow))
  if (p.openAsOf) sp.set('open_as_of', p.openAsOf)
  if (p.tbl.length) sp.set('tbl', p.tbl.join(','))
  return sp
}

export type RpcCtx = { mcdoClientId: string | null; targets: Targets }

/** The jsonb argument for ci_stats / ci_stats_rows. No scope arrays: RLS scopes. */
export function toRpcInput(p: CiStatsParams, ctx: RpcCtx, opts?: { keys?: readonly string[] }): Record<string, unknown> {
  const out: Record<string, unknown> = { from: p.from, to: p.to, by: p.by, basis: p.basis, stage: p.stage, targets: ctx.targets }
  if (p.risk) out.risk = p.risk
  if (p.crit[0] !== 1 || p.crit[1] !== 10) { out.crit_min = p.crit[0]; out.crit_max = p.crit[1] }
  if (p.type) out.type = p.type
  if (p.client !== 'all') { const id = p.client ?? ctx.mcdoClientId; if (id) out.client = id }
  for (const k of PLACE_KEYS) if (p[k]) out[k] = p[k]
  if (p.cctv) out.cctv = p.cctv
  if (p.photos !== null) out.photos = p.photos
  if (p.video !== null) out.video = p.video
  if (p.gps !== null) out.gps = p.gps
  if (p.timeSpent !== null) out.time_spent = p.timeSpent
  if (p.filed24 !== null) out.filed24 = p.filed24
  if (p.hour !== null) out.hour = p.hour
  if (p.dow !== null) out.dow = p.dow
  if (p.openAsOf) out.open_as_of = p.openAsOf
  // Tiered loading (20260909120000): name the top-level keys this call actually needs and
  // ci_stats builds only those. Absent means every key, which is what the export routes
  // want. Sorted so two requests for the same set produce the same input object.
  // toNumberRpcInput below never passes it -- ci_stats_now has no p.keys and would raise.
  if (opts?.keys && opts.keys.length) out.keys = [...opts.keys].sort()
  return out
}

/** The jsonb argument for ci_stats_now: everything except the period keys (spec §4). */
export function toNowRpcInput(p: CiStatsParams, ctx: RpcCtx): Record<string, unknown> {
  const full = toRpcInput(p, ctx)
  // `open_as_of` goes with them: ci_stats_now answers "what is open RIGHT NOW" and has
  // no date window at all, so an as-of boundary is not a thing it can mean.
  for (const k of ['from', 'to', 'by', 'basis', 'stage', 'cmp', 'open_as_of']) delete full[k]
  return full
}

function monthBounds(ym: string): { from: string; to: string } {
  const [y, m] = ym.split('-').map(Number)
  const last = new Date(Date.UTC(y, m, 0)).getUTCDate()
  return { from: `${ym}-01`, to: `${ym}-${String(last).padStart(2, '0')}` }
}

/**
 * A saved view of this page, reachable as `?preset=<id>`.
 *
 * 🚨 A preset names the client it reports on in `clientName` — a `clients.name` — and
 * NEVER sets `client` itself. `CiStatsParams.client` is a `clients.id` uuid everywhere
 * else (`null` = McDonald's, `'all'` = every client), and the McDo preset used to put the
 * display name `'McDonalds'` into it, leaving the page to special-case that one literal
 * on the way past. That is the same signature defect `uir_stats` carried until #1169, and
 * it fails the same way: `MCDO_CLIENT_ID` is PRODUCTION-ONLY (supabase/seed/*.sql create
 * McDonald's by name with a fresh uuid on every reset), so an id baked in here matches
 * nothing off prod — and an unmatched client filter is NO filter, not an empty one.
 * `Omit<…, 'client'>` makes the old shape unrepresentable rather than merely discouraged.
 */
export type CiStatsPreset = {
  id: string
  label: string
  /**
   * `clients.name` of the client this preset reports on, resolved per database below.
   * OMITTED means this page's own default, which is McDonald's (`client: null`) — not
   * "every client". Use `allClients` for that.
   */
  clientName?: string
  /** Every client (`client: 'all'`), the one value no `clientName` can express. */
  allClients?: boolean
  /** Opens a detail panel after the redirect (`'board'` is the live case board). */
  view?: string
  params: (today: string) => Partial<Omit<CiStatsParams, 'client'>>
}

export const PRESETS: CiStatsPreset[] = [
  { id: 'mcdo-monthly', label: 'McDo monthly client report', clientName: MCDO_CLIENT_NAME,
    params: (today) => { const prev = addDaysPHT(today.slice(0, 7) + '-01', -1).slice(0, 7); return { ...monthBounds(prev), by: 'month', cmp: true } } },
  { id: 'open-oldest', label: 'Open cases, oldest first', view: 'board',
    params: (today) => ({ from: addDaysPHT(today, -180), to: today, stage: ['open'], basis: 'filed' }) },
  { id: 'this-month', label: 'This month, all clients', allClients: true,
    params: (today) => ({ from: today.slice(0, 7) + '-01', to: today, by: 'day' }) },
]

/**
 * Expand a preset into the full params the URL carries, resolving `clientName` against
 * THIS database's clients.
 *
 * A preset's own fields win over the defaults and nothing else is inherited, so
 * `?preset=…` always lands on the same report whatever the visitor had filtered before.
 *
 * The three client branches, and why this is not `lib/uir-stats/params.ts`'s function
 * under another name — on that page `null` means "every client", on this one it means
 * McDonald's, so every branch below lands somewhere different:
 *
 *   • `allClients` → `'all'`.
 *   • no `clientName` → `null`, this page's default, which IS McDonald's. (UIR's
 *     equivalent branch means the opposite, which is exactly the trap.)
 *   • a `clientName` that resolves to McDonald's → `null` as well, because null already
 *     means McDonald's here. `toRpcInput` then fills in `ctx.mcdoClientId` just as it
 *     does on an ordinary visit and `serializeCiStatsParams` omits the param, so the URL
 *     a preset redirects to is unchanged by this refactor.
 *
 * A `clientName` this database has no row for resolves to `'all'` — the report covers
 * every client rather than silently covering McDonald's, which is what falling through
 * to `null` would have meant. An unmatched client filter is NO filter, never an empty
 * one, so the loud answer is the safe one.
 */
export function presetParams(
  preset: CiStatsPreset,
  today: string,
  clients: readonly { id: string; name: string }[],
): CiStatsParams {
  const base = parseCiStatsParams(new URLSearchParams(), today)
  const mcdoId = clients.find((c) => c.name === MCDO_CLIENT_NAME)?.id ?? null
  let client: string | null
  if (preset.allClients) client = 'all'
  else if (!preset.clientName) client = null
  else {
    const named = clients.find((c) => c.name === preset.clientName)?.id ?? null
    client = named === null ? 'all' : named === mcdoId ? null : named
  }
  return { ...base, ...preset.params(today), client }
}
