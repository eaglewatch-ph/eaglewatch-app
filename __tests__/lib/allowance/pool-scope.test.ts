import { describe, it, expect } from 'vitest'
import { groupPools, type PoolMemberRow } from '@/lib/detachments/pools'
import { computeAllowanceRow } from '@/lib/allowance/compute-pure'
import {
  allowanceKey, attributedAmounts, blankAllowance, createPoolScope, memberHeadcount, pooledBlankRowsNotMissing,
} from '@/lib/allowance/pool-scope'
import type { AllowanceRow, SupervisorAssignment, TierRow } from '@/lib/allowance/types'
import type { IdofEntry } from '@/types/master-lists'

const ASOF = '2026-10-14' // a Wednesday
const TIERS: TierRow[] = [[4, 600], [7, 1000], [11, 2000], [21, 3000], [31, 4000]].map(([threshold, amount]) => ({
  version: 1, effective_from: '2024-01-01', effective_to: null, threshold, amount, per_guard_addl: 100,
}))
const NAMES: Record<string, string> = { omega: 'Omega Ortigas', s36: '36th Site', s37: '37th Site', s39: '39th Site', gamma: 'Gamma', ub: 'UB', acc: 'Accenture Cybergate', adhoc: 'Accenture ADHOC' }

const DAYS = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun']
const idof = (det: string, ds: number, ns: number, over: Record<string, unknown> = {}) => ({
  id: `${det}-${ds}-${ns}-${over.request_type ?? 'inc'}`, detachment_id: det, post_type: 'permanent', request_type: 'increase',
  start_date: '2024-01-01', end_date: null,
  ...Object.fromEntries(DAYS.flatMap((d) => [[`${d}_ds_count`, ds], [`${d}_ns_count`, ns]])),
  ...over,
}) as unknown as IdofEntry
const one = (det: string, ds: number, ns: number): IdofEntry[] => [idof(det, ds, ns)]

const det = (id: string, over: Partial<PoolMemberRow> = {}): PoolMemberRow => ({
  id, name: NAMES[id] ?? id, parent_detachment_id: null, status: 'operational', end_date: null, ds_count: null, ns_count: null, start_date: null, reliever_ratio: null, ...over,
})
const sup = (employee_id: string, position: SupervisorAssignment['position'], shift: SupervisorAssignment['shift'] = null): SupervisorAssignment =>
  ({ employee_id, position, shift })
const stored = (detachment_id: string, employee_id: string, over: Partial<AllowanceRow> = {}): AllowanceRow =>
  ({ ...blankAllowance(detachment_id, employee_id), ...over })

function makeScope(o: { rows: PoolMemberRow[]; idofs?: Record<string, IdofEntry[]>; sups?: Record<string, SupervisorAssignment[]>; stored?: AllowanceRow[]; asOf?: string }) {
  const asOf = o.asOf ?? ASOF
  const { pools, poolOf } = groupPools(o.rows, asOf)
  return createPoolScope({
    asOf, pools, poolOf,
    nameById: new Map(o.rows.map((r): [string, string] => [r.id, r.name])),
    idofsByDet: new Map(Object.entries(o.idofs ?? {})),
    supsByDet: new Map(Object.entries(o.sups ?? {})),
    storedByKey: new Map((o.stored ?? []).map((s): [string, AllowanceRow] => [allowanceKey(s.detachment_id, s.employee_id), s])),
  })
}

// ── Omega-shaped: main 0/0, 5 subs, the SAME DC on all six, 2700 recorded on one sub ─────────────────────
const SUBS = ['s36', 's37', 's39', 'gamma', 'ub']
const DC = sup('dc', 'Detachment Commander')
const OMEGA_IDOFS = { s36: one('s36', 1, 3), s37: one('s37', 2, 3), s39: one('s39', 2, 2), gamma: one('gamma', 1, 5), ub: one('ub', 2, 4) }
const OMEGA_SUPS = Object.fromEntries(['omega', ...SUBS].map((d) => [d, [DC]]))
const omega = (link = true) => makeScope({
  rows: [det('omega'), ...SUBS.map((s) => det(s, { parent_detachment_id: link ? 'omega' : null }))],
  idofs: OMEGA_IDOFS, sups: OMEGA_SUPS,
  stored: [stored('s36', 'dc', { client_subsidized: '2700' })],
})

describe('Omega-shaped pool (R1, R3, R4)', () => {
  it('the main row is judged on the pool: 8 DS + 17 NS = 25, handled 24, Standard 3000, 2700 recorded on a sub -> Lacking -300', () => {
    const r = omega().compute({ detachmentId: 'omega', self: DC, tiers: TIERS })
    expect(r).toMatchObject({ handled: 24, standard: '3000', total_actual: 2700, excess_lacking: -300, own_total_actual: null })
    expect(r.pool).toMatchObject({
      kind: 'main-pooled', subCount: 5, pooled: { ds_count: 8, ns_count: 17 }, included_total: 2700, actual_client: 2700, actual_agency: null,
    })
    expect(r.pool && r.pool.kind === 'main-pooled' && r.pool.included).toEqual([{ detachment_id: 's36', name: '36th Site', total_actual: 2700 }])
    expect(r.pool && r.pool.kind === 'main-pooled' && r.pool.members.map((m) => m.name)).toEqual(['Omega Ortigas', '36th Site', '37th Site', '39th Site', 'Gamma', 'UB'])
  })
  it('every sub row of the same person reads "Counted on <main>": no Handled, Standard, Excess or tier; the recorded amount stays visible as own_total_actual', () => {
    const sc = omega()
    for (const s of SUBS) {
      const r = sc.compute({ detachmentId: s, self: DC, tiers: TIERS })
      expect(r).toEqual({
        handled: null, standard: null, total_actual: null, excess_lacking: null,
        own_total_actual: s === 's36' ? 2700 : null,
        pool: { kind: 'counted-on-main', mainId: 'omega', mainName: 'Omega Ortigas', own_total_actual: s === 's36' ? 2700 : null },
      })
    }
  })
  it('unlinked, the same six detachments behave exactly as today (main -1, no Standard)', () => {
    const r = omega(false).compute({ detachmentId: 'omega', self: DC, tiers: TIERS })
    expect(r).toMatchObject({ handled: -1, standard: null, pool: null })
    expect(omega(false).compute({ detachmentId: 's37', self: DC, tiers: TIERS })).toMatchObject({ handled: 4, standard: '600', pool: null })
  })
})

// ── Accenture-shaped: main 10/10 with DC + ADC + Reliever, sub 5/5 without supervisors ────────────────────
describe('Accenture-shaped pool (R1, R2)', () => {
  const DCa = sup('dc', 'Detachment Commander', 'DS'), ADC = sup('adc', 'Assistant Detachment Commander', 'NS'), REL = sup('rel', 'Supervisor Reliever', 'NS')
  const make = (link: boolean) => makeScope({
    rows: [det('acc'), det('adhoc', { parent_detachment_id: link ? 'acc' : null })],
    idofs: { acc: one('acc', 10, 10), adhoc: one('adhoc', 5, 5) }, sups: { acc: [DCa, ADC, REL] },
  })
  it('DC: (15+15) - 1 - 2 on-DAR siblings = 27 -> 3000 (own scope would be 17 -> 2000)', () => {
    expect(make(true).compute({ detachmentId: 'acc', self: DCa, tiers: TIERS })).toMatchObject({ handled: 27, standard: '3000' })
    expect(make(false).compute({ detachmentId: 'acc', self: DCa, tiers: TIERS })).toMatchObject({ handled: 17, standard: '2000' })
  })
  it('ADC: pool NS 15 - 1 - 1 same-shift sibling (the NS reliever) = 13 -> 2000 (own scope 8 -> 1000)', () => {
    expect(make(true).compute({ detachmentId: 'acc', self: ADC, tiers: TIERS })).toMatchObject({ handled: 13, standard: '2000' })
    expect(make(false).compute({ detachmentId: 'acc', self: ADC, tiers: TIERS })).toMatchObject({ handled: 8, standard: '1000' })
  })
  it('Reliever stays Pro-Rated and keeps own-detachment scope (byte-identical to unpooled)', () => {
    const pooled = make(true).compute({ detachmentId: 'acc', self: REL, tiers: TIERS })
    expect(pooled).toMatchObject({ handled: 8, standard: 'Pro-Rated', pool: null })
    expect(pooled).toEqual(make(false).compute({ detachmentId: 'acc', self: REL, tiers: TIERS }))
  })
})

describe('distinct-person sibling dedupe (R2) and a sub-only supervisor (R5)', () => {
  const dc = sup('dc', 'Detachment Commander'), spv = sup('spv', 'Supervisor', 'DS'), spv2 = sup('spv2', 'Supervisor', 'DS')
  const sc = makeScope({
    rows: [det('m'), det('s', { parent_detachment_id: 'm' })],
    idofs: { m: one('m', 10, 10), s: one('s', 5, 5) },
    sups: { m: [dc, spv], s: [spv, spv2] },          // spv on BOTH, spv2 only on the sub
  })
  it('a person assigned on main and sub counts once: DC = 30 - 1 - 2 (spv, spv2) = 27, not 26', () => {
    expect(sc.compute({ detachmentId: 'm', self: dc, tiers: TIERS }).handled).toBe(27)
  })
  it('a Supervisor on the main: pooled DS 15 - 1 - 1 same-shift sibling = 13 -> 2000', () => {
    expect(sc.compute({ detachmentId: 'm', self: spv, tiers: TIERS })).toMatchObject({ handled: 13, standard: '2000' })
  })
  it('the same person on the sub is counted on the main', () => {
    expect(sc.compute({ detachmentId: 's', self: spv, tiers: TIERS }).pool).toMatchObject({ kind: 'counted-on-main', mainId: 'm' })
  })
  it('a sub supervisor who is NOT on the main keeps own scope (5 - 1 - 1 = 3, no tier) and carries the pool note', () => {
    const r = sc.compute({ detachmentId: 's', self: spv2, tiers: TIERS })
    expect(r).toMatchObject({ handled: 3, standard: null, pool: { kind: 'sub-own-scope', mainId: 'm', mainName: 'm', reason: 'no-main-row' } })
  })
})

describe('one person, two assignments in a pool: which entry stands for them (R2)', () => {
  // x is a Supervisor on DS at the MAIN and on NS at the SUB. a is a DS Supervisor and b an NS Supervisor, both on the main.
  const x = sup('x', 'Supervisor', 'DS'), xSub = sup('x', 'Supervisor', 'NS'), a = sup('a', 'Supervisor', 'DS'), b = sup('b', 'Supervisor', 'NS')
  const sc = makeScope({
    rows: [det('m'), det('s', { parent_detachment_id: 'm' })],
    idofs: { m: one('m', 10, 10), s: one('s', 5, 5) },
    sups: { m: [x, a, b], s: [xSub] },
  })
  it('the main\'s entry wins the tie, so x counts ONCE, as a DS sibling', () => {
    // DS Supervisor a: pool DS 15 - 1 (self) - 1 same-shift DS other (x, as the main's DS entry) = 13
    expect(sc.compute({ detachmentId: 'm', self: a, tiers: TIERS }).handled).toBe(13)
    // NS Supervisor b: pool NS 15 - 1 (self) - 0 (x is NOT an NS sibling; it was NOT counted twice) = 14
    expect(sc.compute({ detachmentId: 'm', self: b, tiers: TIERS }).handled).toBe(14)
    // x itself on the main: DS 15 - 1 - 1 (a) = 13
    expect(sc.compute({ detachmentId: 'm', self: x, tiers: TIERS }).handled).toBe(13)
  })
})

describe('liveness and clamping (R1, R9)', () => {
  const rows = [
    det('m'), det('a', { parent_detachment_id: 'm' }),
    det('old', { parent_detachment_id: 'm', end_date: '2026-01-01' }),          // expired
    det('dead', { parent_detachment_id: 'm', status: 'terminated' }),           // terminated
  ]
  const idofs = { m: one('m', 0, 0), a: one('a', 5, 5), old: one('old', 9, 9), dead: one('dead', 9, 9) }
  it('an expired or terminated sub contributes nothing and is not a member', () => {
    const sc = makeScope({ rows, idofs, sups: { m: [DC] } })
    expect(sc.headcountScope('m')).toMatchObject({ kind: 'pool-main', pooled: { ds_count: 5, ns_count: 5 } })
    expect((sc.headcountScope('m') as { members: unknown[] }).members).toHaveLength(2)
    expect(sc.headcountScope('old')).toEqual({ kind: 'own' })
    expect(sc.compute({ detachmentId: 'm', self: DC, tiers: TIERS }).handled).toBe(9)
  })
  it('a main whose subs all ended is byte-identical to the plain computation', () => {
    const sc = makeScope({ rows: [det('m'), det('old', { parent_detachment_id: 'm', end_date: '2026-01-01' })], idofs: { m: one('m', 6, 6), old: one('old', 9, 9) }, sups: { m: [DC] },
      stored: [stored('m', 'dc', { client_subsidized: '1000', agency_subsidized: '500' })] })
    const direct = computeAllowanceRow({ self: DC, siblings: [DC], headcount: { ds_count: 6, ns_count: 6 }, tiers: TIERS,
      stored: stored('m', 'dc', { client_subsidized: '1000', agency_subsidized: '500' }) })
    expect(sc.compute({ detachmentId: 'm', self: DC, tiers: TIERS })).toEqual({ ...direct, own_total_actual: 1500, pool: null })
    expect(sc.headcountScope('m')).toEqual({ kind: 'own' })
  })
  it('an unlinked detachment is byte-identical to the plain computation', () => {
    const sc = makeScope({ rows: [det('x')], idofs: { x: one('x', 3, 4) }, sups: { x: [DC] } })
    const direct = computeAllowanceRow({ self: DC, siblings: [DC], headcount: { ds_count: 3, ns_count: 4 }, tiers: TIERS, stored: blankAllowance('x', 'dc') })
    expect(sc.compute({ detachmentId: 'x', self: DC, tiers: TIERS })).toEqual({ ...direct, own_total_actual: null, pool: null })
  })
  it('clamps per member: a net-negative member cannot cancel another member\'s guards', () => {
    const sc = makeScope({ rows: [det('m'), det('a', { parent_detachment_id: 'm' })],
      idofs: { m: [idof('m', 3, 3, { request_type: 'decrease' })], a: one('a', 5, 5) }, sups: { m: [DC] } })
    expect(sc.headcountScope('m')).toMatchObject({ pooled: { ds_count: 5, ns_count: 5 } })
  })
})

// E-U2: date boundaries. PHT midnight rolls Wed 10-14 into Thu 10-15 — the counts differ per weekday.
describe('headcount date boundaries (E-U2)', () => {
  const perDay = (over: Record<string, unknown> = {}) => idof('x', 0, 0, { wed_ds_count: 3, wed_ns_count: 4, thu_ds_count: 6, thu_ns_count: 7, ...over })
  it('Wednesday and Thursday read different weekday counts', () => {
    expect(memberHeadcount([perDay()], '2026-10-14')).toEqual({ ds_count: 3, ns_count: 4 })
    expect(memberHeadcount([perDay()], '2026-10-15')).toEqual({ ds_count: 6, ns_count: 7 })
  })
  it('start_date and end_date are inclusive; the day before the start and the day after the end are out', () => {
    const line = perDay({ start_date: '2026-10-14', end_date: '2026-10-14' })
    expect(memberHeadcount([line], '2026-10-14')).toEqual({ ds_count: 3, ns_count: 4 })
    expect(memberHeadcount([line], '2026-10-13')).toEqual({ ds_count: 0, ns_count: 0 })
    expect(memberHeadcount([line], '2026-10-15')).toEqual({ ds_count: 0, ns_count: 0 })
  })
  it('a pooled main on Thursday uses the Thursday figures of every member', () => {
    const rows = [det('m'), det('a', { parent_detachment_id: 'm' })]
    const sc = makeScope({ rows, asOf: '2026-10-15', idofs: { m: [perDay({ detachment_id: 'm' })], a: [perDay({ detachment_id: 'a' })] }, sups: { m: [DC] } })
    expect(sc.headcountScope('m')).toMatchObject({ pooled: { ds_count: 12, ns_count: 14 } })
  })
})

describe('overrides win on the row they are set on (R6)', () => {
  const rows = [det('m'), det('a', { parent_detachment_id: 'm' }), det('b', { parent_detachment_id: 'm' })]
  const idofs = { m: one('m', 0, 0), a: one('a', 5, 5), b: one('b', 5, 5) }
  const sups = { m: [DC], a: [DC], b: [DC] }
  it('a sub row with a standard_override is judged by itself and is NOT added to the main', () => {
    const sc = makeScope({ rows, idofs, sups, stored: [
      stored('a', 'dc', { client_subsidized: '1000' }),
      stored('b', 'dc', { client_subsidized: '500', standard_override: '600' }),
    ] })
    const main = sc.compute({ detachmentId: 'm', self: DC, tiers: TIERS })
    expect(main).toMatchObject({ handled: 19, standard: '2000', total_actual: 1000, excess_lacking: -1000 })
    expect(main.pool && main.pool.kind === 'main-pooled' && main.pool.included.map((i) => i.detachment_id)).toEqual(['a'])
    expect(sc.compute({ detachmentId: 'b', self: DC, tiers: TIERS })).toMatchObject({
      standard: '600', total_actual: 500, excess_lacking: -100, pool: { kind: 'sub-own-scope', reason: 'has-override' },
    })
  })
  it('a main row\'s standard_override applies on top of the pooled inputs', () => {
    const sc = makeScope({ rows, idofs, sups, stored: [stored('m', 'dc', { standard_override: '2500' }), stored('a', 'dc', { client_subsidized: '2000' })] })
    expect(sc.compute({ detachmentId: 'm', self: DC, tiers: TIERS })).toMatchObject({ standard: '2500', total_actual: 2000, excess_lacking: -500 })
  })
  it('a count_override on the main replaces the pooled Handled', () => {
    const sc = makeScope({ rows, idofs, sups, stored: [stored('m', 'dc', { count_override: 8 })] })
    expect(sc.compute({ detachmentId: 'm', self: DC, tiers: TIERS })).toMatchObject({ handled: 8, standard: '1000' })
  })
})

describe('computeAnchored, headcountScope, pooledBlankRowsNotMissing, attributedAmounts', () => {
  it('a counted-on-main sub row resolves to the main\'s judged row', () => {
    const r = omega().computeAnchored({ detachmentId: 'ub', self: DC, tiers: TIERS })
    expect(r.detachmentId).toBe('omega')
    expect(r.result).toMatchObject({ handled: 24, standard: '3000', total_actual: 2700 })
  })
  it('headcountScope: main = pooled, sub = link to main, unlinked = own', () => {
    expect(omega().headcountScope('omega')).toMatchObject({ kind: 'pool-main', pooled: { ds_count: 8, ns_count: 17 } })
    expect(omega().headcountScope('gamma')).toEqual({ kind: 'pool-sub', mainId: 'omega', mainName: 'Omega Ortigas' })
    expect(omega(false).headcountScope('omega')).toEqual({ kind: 'own' })
  })
  it('launchpad rule: counted-on-main blanks and a main whose pool has money recorded are not "missing"', () => {
    const blank = ['omega', 'gamma', 'ub', 's37', 's39'].map((d) => ({ detachment_id: d, employee_id: 'dc' }))
    expect(pooledBlankRowsNotMissing(omega(), blank)).toBe(5)
    const noMoney = makeScope({ rows: [det('omega'), ...SUBS.map((s) => det(s, { parent_detachment_id: 'omega' }))], idofs: OMEGA_IDOFS, sups: OMEGA_SUPS })
    expect(pooledBlankRowsNotMissing(noMoney, blank)).toBe(4)   // the main stays missing: nothing recorded anywhere in the pool
  })
  it('E-R4 attribution: main = pooled client/agency, counted-on-main = nothing, plain = null (legacy path)', () => {
    const sc = omega()
    expect(attributedAmounts(sc.compute({ detachmentId: 'omega', self: DC, tiers: TIERS }))).toEqual({ client: 2700, agency: null })
    expect(attributedAmounts(sc.compute({ detachmentId: 's36', self: DC, tiers: TIERS }))).toEqual({ client: null, agency: null })
    expect(attributedAmounts(omega(false).compute({ detachmentId: 'omega', self: DC, tiers: TIERS }))).toBeNull()
  })
})

// E-R3: the roster shows ONE row per person per cluster, computed from the cluster's FIRST detachment (alphabetical).
describe('rosterAssignment (E-R3)', () => {
  const ADC = sup('adc', 'Assistant Detachment Commander', 'NS')
  // 'a-sub' sorts before 'z-main'; the ADC exists on the main only, the DC on both.
  const sc = makeScope({
    rows: [det('z-main'), det('a-sub', { parent_detachment_id: 'z-main' })],
    idofs: { 'z-main': one('z-main', 10, 10), 'a-sub': one('a-sub', 5, 5) }, sups: { 'z-main': [DC, ADC], 'a-sub': [DC] },
  })
  const cluster = ['a-sub', 'z-main']
  it('a main-only ADC is found even though the first cluster member is a sub without them, and is judged on the pool', () => {
    const pick = sc.rosterAssignment(cluster, 'adc')
    expect(pick).toEqual({ detachmentId: 'z-main', self: ADC })
    const r = sc.computeAnchored({ ...pick!, tiers: TIERS })
    expect(r.detachmentId).toBe('z-main')
    expect(r.result).toMatchObject({ handled: 14, standard: '2000' })     // pool NS 15 - 1 - 0 same-shift siblings
  })
  it('a DC on the first member (a sub) is counted on the main and anchored there', () => {
    const pick = sc.rosterAssignment(cluster, 'dc')!
    expect(pick.detachmentId).toBe('a-sub')
    expect(sc.computeAnchored({ ...pick, tiers: TIERS }).detachmentId).toBe('z-main')
  })
  it('an UNPOOLED cluster keeps today\'s behaviour: absent from the first detachment = blank row', () => {
    const plain = makeScope({ rows: [det('a'), det('b')], idofs: { a: one('a', 5, 5), b: one('b', 5, 5) }, sups: { a: [DC], b: [DC, ADC] } })
    expect(plain.rosterAssignment(['a', 'b'], 'adc')).toBeNull()
    expect(plain.rosterAssignment(['a', 'b'], 'dc')).toEqual({ detachmentId: 'a', self: DC })
    expect(plain.rosterAssignment([], 'dc')).toBeNull()
  })
})
