import { authorizedGdsForDate, countLedgerForStore, idofCoversStore } from '@/app/dashboard/admin/master-lists/stores/duty-utils'
import { addDaysPHT, dayOfWeekPHT } from '@/lib/datetime/pht'
import { isLiveDetachment } from '@/lib/detachments/pools'
import type { IdofEntry } from '@/types/master-lists'
import type { SheetRow } from './types'

// The ONE headcount comparison: the daily check's engine (diff.ts) and the Pairing section both call it, so a verdict a person reads when pairing is
// the verdict the check will raise. Pure, no I/O. App figure per weekday = the permanent IDOF ledger (authorizedGdsForDate over countLedgerForStore,
// never temporary-inclusive), or the site's saved ds/ns counts when no permanent IDOF covers it (a "stand-in"). A combined sheet row compares with the
// TOTAL of its sites (owner decision D1); a terminated site is left out of the total.
//
// Pooling: a sub counts WITH its main unless the sheet has its own row for it. For each linked site S the figure also adds every live sub X of S
// (parent_detachment_id = S, lib/detachments/pools.ts isLiveDetachment: not terminated, not ended) that is linked to NO sheet row at all. A sub linked
// to its own row is compared there only; a sub linked to the same row as its main is one of the linked sites and counts once, through its own link.
// One level only.

export { STAND_IN_LABEL } from './stand-in'

export const DAYS = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'] as const

/** What the comparison reads of a detachment (a DetachmentCheckRow has all of it). */
export type HeadcountSite = {
  id: string; name: string; status: string; ds_count: number | null; ns_count: number | null; start_date: string | null
  parent_detachment_id?: string | null; end_date?: string | null
}

/** Where subs come from: every detachment, and every detachment linked to ANY sheet row (a linked sub is never counted with its main). */
export type PoolContext = { all: readonly HeadcountSite[]; linkedIds: ReadonlySet<string> }

/** The live, unlinked subs of one site, by name. */
export function unlinkedSubs(site: HeadcountSite, pool: PoolContext | undefined, today: string): HeadcountSite[] {
  // A sub whose main has ended stands alone (pools.ts): it is not pooled with it.
  if (!pool || !isLiveDetachment({ status: site.status, end_date: site.end_date ?? null }, today)) return []
  return pool.all
    .filter((x) => x.parent_detachment_id === site.id && !pool.linkedIds.has(x.id) && isLiveDetachment({ status: x.status, end_date: x.end_date ?? null }, today))
    .sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id))
}

/** `ids` plus the live unlinked subs of each: every detachment whose IDOF the comparison reads. */
export function withPoolSubs(ids: Iterable<string>, pool: PoolContext, today: string): string[] {
  const byId = new Map(pool.all.map((d) => [d.id, d]))
  const out = new Set(ids)
  for (const id of [...out]) {
    const s = byId.get(id)
    if (s && s.status !== 'terminated') for (const x of unlinkedSubs(s, pool, today)) out.add(x.id)
  }
  return [...out]
}

export type HeadcountPart = { site: HeadcountSite; value: number; /** The linked site this one is a sub of (it counts with it); null for a linked site itself. */ subOf: string | null }

export type HeadcountCell = {
  /** 'Mon DS' .. 'Sun NS': the field name the check's difference carries. */
  field: string
  /** Monday-first weekday index and the shift. */
  idx: number
  shift: 'ds' | 'ns'
  date: string
  /** null = the sheet leaves this cell empty: not compared. */
  sheet: number | null
  /** The total over the counted sites and their pooled subs. */
  app: number
  match: boolean | null
  parts: HeadcountPart[]
}

export type HeadcountComparison = {
  cells: HeadcountCell[]
  /** The linked, non-terminated sites. */
  counted: HeadcountSite[]
  /** Pooled subs counted with their mains, by name. */
  subs: HeadcountSite[]
  /** Per counted site or sub: its figure came from the saved counts (no permanent IDOF encoded). */
  standIn: Map<string, boolean>
}

/**
 * The 7 days from `todayPht`, DS and NS (14 cells, in the check's order: by date, DS then NS), the sheet's cell against the sum of the sites' own
 * authorized counts plus their pooled subs'. `sheetWeekly` is the row's grid (null when the sheet has none: no cell then has a sheet figure).
 * `pool` omitted, or `includeSubs` false = the linked sites' own figures only ("main alone").
 */
export function compareHeadcount(
  sheetWeekly: SheetRow['weekly'] | null | undefined,
  sites: HeadcountSite[],
  idofsByDetachment: Map<string, IdofEntry[]>,
  todayPht: string,
  pool?: PoolContext,
  includeSubs = true,
): HeadcountComparison {
  const counted = sites.filter((s) => s.status !== 'terminated')
  const members = counted.flatMap((s) => [
    { site: s, subOf: null as string | null },
    ...(includeSubs ? unlinkedSubs(s, pool, todayPht).map((x) => ({ site: x, subOf: s.id as string | null })) : []),
  ])
  const ledgers = new Map(members.map(({ site: s }) => {
    const idofs = idofsByDetachment.get(s.id) ?? []
    const ledger = countLedgerForStore(idofs, { id: s.id, ds_count: s.ds_count, ns_count: s.ns_count, status: s.status, start_date: s.start_date }, idofCoversStore(idofs))
    return [s.id, { ledger, standIn: ledger !== idofs }] as const
  }))
  const cells: HeadcountCell[] = []
  for (let i = 0; i < 7; i++) {
    const date = addDaysPHT(todayPht, i)
    const idx = (dayOfWeekPHT(date) + 6) % 7 // the sheet is Monday-first; dayOfWeekPHT is Sunday = 0
    for (const shift of ['ds', 'ns'] as const) {
      const sheet = sheetWeekly?.[shift][idx] ?? null
      const parts = members.map((m) => ({ site: m.site, subOf: m.subOf, value: authorizedGdsForDate((ledgers.get(m.site.id) as { ledger: IdofEntry[] }).ledger, date, shift === 'ds' ? 'day' : 'night') }))
      const app = parts.reduce((n, p) => n + p.value, 0)
      cells.push({ field: `${DAYS[idx]} ${shift.toUpperCase()}`, idx, shift, date, sheet, app, match: sheet === null ? null : app === sheet, parts })
    }
  }
  return { cells, counted, subs: members.filter((m) => m.subOf).map((m) => m.site), standIn: new Map([...ledgers].map(([id, l]) => [id, l.standIn])) }
}

type Differing = { field: string; sheet: number; app: number }

/** A plain, serialisable verdict for the Pairing section. The main fields are the rule the check uses (sites + their pooled subs). */
export type HeadcountView = {
  verdict: 'match' | 'mismatch'
  /** How many linked sites the app total adds up (a combined row's sites). */
  siteCount: number
  /** Some counted site's figure is its saved count (no permanent IDOF encoded). */
  standIn: boolean
  /** The full 7 x 2 grid in Monday-first order: DS cells then NS cells. */
  grid: { field: string; sheet: number | null; app: number; match: boolean | null }[]
  /** Only the differing cells, e.g. { field: 'Sat DS', sheet: 4, app: 7 }. */
  differing: Differing[]
  /** Pooled subs counted in the figure above (empty = none; then there is no "alone" verdict). */
  subNames: string[]
  /** The same sheet row against the linked sites' own figures only; present only when subNames is not empty. */
  alone: { verdict: 'match' | 'mismatch'; differing: Differing[] } | null
  /** Main alone matches but main + subs does not: the sheet probably lists the sub on its own row. */
  hint: string | null
}

const differingOf = (cells: HeadcountCell[]): Differing[] => cells.flatMap((c) => (c.match === false && c.sheet !== null ? [{ field: c.field, sheet: c.sheet, app: c.app }] : []))

/**
 * The verdict for one sheet row against the site(s) it is (or would be) paired with. null when there is nothing to compare: the sheet row has no
 * grid, every cell is empty, or no site is left to count (all terminated). Same rule as the check: a row with no compared cell raises nothing.
 */
export function headcountView(
  sheetWeekly: SheetRow['weekly'] | null | undefined,
  sites: HeadcountSite[],
  idofsByDetachment: Map<string, IdofEntry[]>,
  todayPht: string,
  pool?: PoolContext,
): HeadcountView | null {
  if (!sheetWeekly) return null
  const { cells, counted, subs, standIn } = compareHeadcount(sheetWeekly, sites, idofsByDetachment, todayPht, pool)
  if (counted.length === 0 || cells.every((c) => c.sheet === null)) return null
  const differing = differingOf(cells)
  const byField = new Map(cells.map((c) => [c.field, c]))
  const grid = DAYS.flatMap((d) => (['DS', 'NS'] as const).map((s) => byField.get(`${d} ${s}`) as HeadcountCell)).map((c) => ({ field: c.field, sheet: c.sheet, app: c.app, match: c.match }))
  const subNames = subs.map((s) => s.name)
  let alone: HeadcountView['alone'] = null
  if (subs.length > 0) {
    const aloneDiff = differingOf(compareHeadcount(sheetWeekly, sites, idofsByDetachment, todayPht, pool, false).cells)
    alone = { verdict: aloneDiff.length === 0 ? 'match' : 'mismatch', differing: aloneDiff }
  }
  const hint = alone?.verdict === 'match' && differing.length > 0 ? `The sheet may list ${subNames.join(', ')} on its own row — pair it there.` : null
  return { verdict: differing.length === 0 ? 'match' : 'mismatch', siteCount: counted.length, standIn: [...standIn.values()].some(Boolean), grid, differing, subNames, alone, hint }
}

/**
 * One line for a pair card or a table row: "Same as the sheet every shift", "Sheet 7 every shift, app 0" (every compared shift differs the same way), or the
 * count of differing shifts with the first two named. "of N" counts only the cells the sheet fills; "every shift" is said only when all 14 are compared,
 * otherwise the line names how many shifts the sheet fills.
 */
export function headcountSummary(view: HeadcountView): string {
  const compared = view.grid.filter((g) => g.sheet !== null).length
  const all = compared === view.grid.length
  if (view.verdict === 'match' || view.differing.length === 0) return all ? 'Same as the sheet every shift' : `Same as the sheet on the ${compared} shifts it fills`
  const first = view.differing[0]
  if (compared > 1 && view.differing.length === compared && view.differing.every((d) => d.sheet === first.sheet && d.app === first.app)) return `Sheet ${first.sheet} ${all ? 'every shift' : `on all ${compared} shifts it fills`}, app ${first.app}`
  const named = view.differing.slice(0, 2).map((d) => `${d.field} sheet ${d.sheet}, app ${d.app}`).join(' · ')
  const n = view.differing.length
  return `${n} of ${compared} shifts ${n === 1 ? 'differs' : 'differ'}: ${named}${n > 2 ? ' …' : ''}`
}
