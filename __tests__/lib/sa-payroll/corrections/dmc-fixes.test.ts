import { describe, it, expect, vi, beforeEach } from 'vitest'
import { fakeAdmin, uid, PERIOD_1, PERIOD_2, type Req } from './fake-admin'
vi.mock('server-only', () => ({}))
vi.mock('@/lib/supabase/admin', () => ({ hasAdminClient: vi.fn(() => false), createAdminClient: vi.fn() }))
vi.mock('@/lib/sa-payroll/corrections/preview', () => ({ previewCorrection: vi.fn() }))
const listLoader = vi.hoisted(() => ({ reject: false }))
vi.mock('@/lib/sa-payroll/corrections/history', async (orig) => {
  const real = await orig<typeof import('@/lib/sa-payroll/corrections/history')>()
  return { ...real, loadCorrectionsList: (...a: Parameters<typeof real.loadCorrectionsList>) => (listLoader.reject ? Promise.reject(new Error('boom')) : real.loadCorrectionsList(...a)) }
})
import { loadDmcFixes } from '@/lib/sa-payroll/corrections/dmc-fixes'
import { loadAppliedFixCounts, appliedFixKey } from '@/lib/sa-payroll/corrections/applied-counts'
import { phtDateOf } from '@/lib/datetime/pht'
type Row = Record<string, unknown>
const SA = uid(900)
const OTHER_SA = uid(901)
const ADMIN_A = uid(910)
const ADMIN_B = uid(911)
const SA_LOGIN = uid(920)
const TS = (n: number) => new Date(Date.parse('2026-05-01T00:00:00Z') + n * 60_000).toISOString()
let seq = 0
const soundoff = (n: number, o: Row = {}): Row => ({ id: uid(n), type: 'start', submitted_at: '2026-05-05T00:00:00.000Z', deleted_at: null, ...o })
const correction = (n: number, o: Row = {}): Row => ({
  id: uid(1000 + n), sa_id: SA, soundoff_id: uid(n), kind: 'trash', proposed_at: null, reviewer_proposed_at: null, reason: `reason ${n}`, status: 'applied',
  requested_by: ADMIN_A, requested_at: TS(++seq), decided_by: ADMIN_A, decided_at: TS(seq), reverted_by: null, reverted_at: null, revert_reason: null,
  before: [{ id: uid(n), submitted_at: '2026-05-05T00:00:00.000Z' }], after: [{ id: uid(n), submitted_at: '2026-05-05T00:00:00.000Z' }],
  target_snapshot: { id: uid(n), submitted_at: '2026-05-05T00:00:00.000Z' }, created_soundoff_id: null, ...o,
})
const tables = (o: Record<string, Row[]> = {}) => ({
  sa_soundoff_corrections: [] as Row[], sa_soundoffs: [] as Row[], payroll_periods: [PERIOD_1, PERIOD_2] as Row[],
  profiles: [{ id: ADMIN_A, full_name: 'Ana Admin' }, { id: ADMIN_B, full_name: 'Ben Boss' }] as Row[],
  employees: [{ id: SA, full_name: 'Sam SA', user_id: SA_LOGIN, linked_user_ids: [] }, { id: OTHER_SA, full_name: 'Olga SA', user_id: null, linked_user_ids: [] }] as Row[],
  ...o,
})

const P = { periodStart: '2026-05-01', periodEnd: '2026-05-15' }
beforeEach(() => { listLoader.reject = false; vi.spyOn(console, 'error').mockImplementation(() => {}) })

describe('loadDmcFixes', () => {
  it('keeps applied and reverted fixes whose duty is in the period; drops waiting / declined / withdrawn and other periods', async () => {
    const t = tables({
      sa_soundoff_corrections: [
        correction(1), // applied, 2026-05-05 -> in
        correction(2, { status: 'reverted', reverted_by: ADMIN_B, reverted_at: TS(50), revert_reason: 'x' }), // reverted, in
        correction(3, { status: 'requested', decided_by: null, decided_at: null }), correction(4, { status: 'rejected' }), correction(5, { status: 'cancelled' }),
        correction(6, { target_snapshot: { id: uid(6), submitted_at: '2026-05-20T00:00:00.000Z' }, before: [{ id: uid(6), submitted_at: '2026-05-20T00:00:00.000Z' }], after: [{ id: uid(6), submitted_at: '2026-05-20T00:00:00.000Z' }] }), // next period
      ],
      sa_soundoffs: [1, 2, 3, 4, 5, 6].map((n) => soundoff(n)),
    })
    const r = await loadDmcFixes(fakeAdmin({ tables: t }).client, { saId: SA, ...P })
    expect(r.ok && r.items.map((i) => i.id).sort()).toEqual([uid(1001), uid(1002)])
  })
  it('reads only this SA', async () => {
    const t = tables({ sa_soundoff_corrections: [correction(1), correction(2, { sa_id: OTHER_SA })], sa_soundoffs: [soundoff(1), soundoff(2)] })
    const fake = fakeAdmin({ tables: t })
    const r = await loadDmcFixes(fake.client, { saId: SA, ...P })
    expect(r.ok && r.items).toHaveLength(1)
  })
  it('a failed list read is { ok: false }, never an empty list', async () => {
    const fake = fakeAdmin({ tables: tables(), failWhen: (q: Req) => q.table === 'sa_soundoff_corrections' })
    expect(await loadDmcFixes(fake.client, { saId: SA, ...P })).toEqual({ ok: false })
  })
  it('a REJECTING list loader is { ok: false }: loadDmcFixes never rejects (the page Promise.all must survive)', async () => {
    listLoader.reject = true
    await expect(loadDmcFixes(fakeAdmin({ tables: tables() }).client, { saId: SA, ...P })).resolves.toEqual({ ok: false })
  })
  it('STRICT: an unreadable stored instant on an applied fix is { ok: false }, never a silently shorter list', async () => {
    const t = tables({ sa_soundoff_corrections: [correction(1, { target_snapshot: { id: uid(1), submitted_at: 'garbage' } })], sa_soundoffs: [soundoff(1)] })
    expect(await loadDmcFixes(fakeAdmin({ tables: t }).client, { saId: SA, ...P })).toEqual({ ok: false })
  })
  // ---- the list read is bounded IN THE QUERY by the period's PHT window widened by the 48 h correction-shape slack ----
  // 1-15 May -> 2026-04-28T16:00:00.000Z (May 1 00:00 PHT - 48 h) .. 2026-05-17T15:59:59.999Z (May 15 23:59:59.999 PHT + 48 h)
  const LO = '2026-04-28T16:00:00.000Z'
  const HI = '2026-05-17T15:59:59.999Z'
  const snapAt = (n: number, iso: string, o: Row = {}) => correction(n, { target_snapshot: { id: uid(n), submitted_at: iso }, before: [{ id: uid(n), submitted_at: iso }], after: [{ id: uid(n), submitted_at: iso }], ...o })
  const listRead = (fake: ReturnType<typeof fakeAdmin>) => fake.requests.find((q) => q.table === 'sa_soundoff_corrections' && q.filters.some(([op]) => op === 'or'))
  it('the list query carries the PHT window bounds plus the slack, and still the SA filter', async () => {
    const fake = fakeAdmin({ tables: tables() })
    await loadDmcFixes(fake.client, { saId: SA, ...P })
    const q = listRead(fake)
    expect(q).toBeDefined()
    expect(String(q!.filters.find(([op]) => op === 'or')![1][0])).toContain(`and(target_snapshot->>submitted_at.gte.${LO},target_snapshot->>submitted_at.lte.${HI})`)
    expect(q!.filters).toContainEqual(['eq', ['sa_id', SA]])
  })
  it('a fix 1 ms outside the window on either side is not fetched; edge fixes (correct_time moved exactly 48 h into the period) are fetched AND listed', async () => {
    const t = tables({
      sa_soundoff_corrections: [
        snapAt(1, '2026-04-28T15:59:59.999Z'), snapAt(2, '2026-05-17T16:00:00.000Z'),
        snapAt(3, LO, { kind: 'correct_time', proposed_at: '2026-04-30T16:00:00.000Z' }),
        snapAt(4, HI, { kind: 'correct_time', proposed_at: '2026-05-15T15:59:59.999Z' }),
        snapAt(5, '2026-05-05T00:00:00.000Z'),
      ],
      sa_soundoffs: [1, 2, 3, 4, 5].map((n) => soundoff(n)),
    })
    const fake = fakeAdmin({ tables: t })
    const r = await loadDmcFixes(fake.client, { saId: SA, ...P })
    expect(listRead(fake)!.returned).toBe(3)
    expect(r.ok && r.items.map((i) => i.id).sort()).toEqual([uid(1003), uid(1004), uid(1005)])
  })
  it('an unreadable snapshot instant is still fetched by the bounded read, so the card stays { ok: false } rather than losing the row', async () => {
    for (const snap of [{ id: 'x' }, { id: 'x', submitted_at: null }]) {
      const t = tables({ sa_soundoff_corrections: [correction(1, { target_snapshot: snap })], sa_soundoffs: [soundoff(1)] })
      expect(await loadDmcFixes(fakeAdmin({ tables: t }).client, { saId: SA, ...P })).toEqual({ ok: false })
    }
  })
  it('a malformed instant shaped like an ISO-Z one (month 13, day 32, hour 25) sorts outside the text window but is still fetched, so the card is { ok: false }, never a silently shorter list', async () => {
    for (const bad of ['2026-13-01T00:00:00.000Z', '2026-05-32T00:00:00.000Z', '2026-05-01T25:00:00.000Z']) {
      const t = tables({ sa_soundoff_corrections: [snapAt(1, bad)], sa_soundoffs: [soundoff(1)] })
      const fake = fakeAdmin({ tables: t })
      expect(await loadDmcFixes(fake.client, { saId: SA, ...P })).toEqual({ ok: false })
      expect(listRead(fake)!.returned).toBe(1)
    }
  })
  it('a valid canonical instant just outside the window is still not fetched', async () => {
    const t = tables({ sa_soundoff_corrections: [snapAt(1, '2026-05-17T16:00:00.000Z')], sa_soundoffs: [soundoff(1)] })
    const fake = fakeAdmin({ tables: t })
    expect(await loadDmcFixes(fake.client, { saId: SA, ...P })).toEqual({ ok: true, items: [] })
    expect(listRead(fake)!.returned).toBe(0)
  })
  // valid corrections only (add_end: S < T <= S + 24h). PHT = UTC+8. Each case returns [on the 1-15 card, on the 16-31 card].
  const cardCounts = async (c: Row) => {
    const fake = fakeAdmin({ tables: tables({ sa_soundoff_corrections: [c], sa_soundoffs: [soundoff(1)] }) })
    const first = await loadDmcFixes(fake.client, { saId: SA, ...P })
    const second = await loadDmcFixes(fake.client, { saId: SA, periodStart: '2026-05-16', periodEnd: '2026-05-31' })
    return [first.ok && first.items.length, second.ok && second.items.length]
  }
  it('uses the COMMITTED time: the SA asked the 16th (10:00 PHT), the reviewer applied the 15th (22:00 PHT) -> on the 1-15 card, NOT on the 16-31 card', async () => {
    expect(await cardCounts(correction(1, {
      kind: 'add_end', proposed_at: '2026-05-16T02:00:00.000Z', reviewer_proposed_at: '2026-05-15T14:00:00.000Z',
      target_snapshot: { id: uid(1), submitted_at: '2026-05-15T08:00:00.000Z' }, before: [], after: [{ id: uid(99), submitted_at: '2026-05-15T14:00:00.000Z' }],
    }))).toEqual([1, 0])
  })
  it('a SAME-DAY May 16 duty is on the 16-31 card ONLY (no cut-off double listing); an OVERNIGHT May 15 22:00 -> May 16 02:00 PHT duty is on BOTH', async () => {
    expect(await cardCounts(correction(1, {
      kind: 'add_end', proposed_at: '2026-05-16T09:00:00.000Z',
      target_snapshot: { id: uid(1), submitted_at: '2026-05-16T01:00:00.000Z' }, before: [], after: [{ id: uid(99), submitted_at: '2026-05-16T09:00:00.000Z' }],
    }))).toEqual([0, 1])
    expect(await cardCounts(correction(1, {
      kind: 'add_end', proposed_at: '2026-05-15T18:00:00.000Z',
      target_snapshot: { id: uid(1), submitted_at: '2026-05-15T14:00:00.000Z' }, before: [], after: [{ id: uid(99), submitted_at: '2026-05-15T18:00:00.000Z' }],
    }))).toEqual([1, 1])
  })
})

// ---- PARITY (E1's contract; it needs both loaders, so it lives here) ----
// Three independent answers must agree, with EXPLICIT expected counts (derived by hand from PHT dates, PHT = UTC+8, against 1-15 / 16-31): (1) the queue count
// (loadAppliedFixCounts), (2) the card (loadDmcFixes), and (3) the ORACLE - the PHT dates of the instants in the stored before / after IMAGES (plus the target
// snapshot for add_*, whose before image is empty), a different source from the target_snapshot / proposed_at / reviewer_proposed_at columns the production
// code reads. A bug shared by (1) and (2) cannot hide behind (3) or behind the literal counts. Every committed row is a VALID correction (the fixture-honesty
// test re-checks the apply RPC's shape rule); a row that could not exist never stands in for a real one.
describe('PARITY: queue count, card and the duty rule agree', () => {
  const at = (iso: string) => ({ submitted_at: iso })
  type Spec = { n: number; kind: string; snap: string; proposed?: string; reviewer?: string; status?: string; touches: [boolean, boolean] }
  const SPECS: Spec[] = [
    { n: 1, kind: 'correct_time', snap: '2026-05-05T01:00:00.000Z', proposed: '2026-05-05T02:00:00.000Z', touches: [true, false] },                       // plain, mid 1-15
    { n: 2, kind: 'add_end', snap: '2026-05-15T08:00:00.000Z', proposed: '2026-05-16T02:00:00.000Z', reviewer: '2026-05-15T14:00:00.000Z', touches: [true, false] }, // asked the 16th, applied the 15th
    { n: 3, kind: 'add_end', snap: '2026-05-15T08:00:00.000Z', proposed: '2026-05-15T14:00:00.000Z', reviewer: '2026-05-15T17:00:00.000Z', touches: [true, true] },  // adjusted to 01:00 PHT on the 16th
    { n: 4, kind: 'add_end', snap: '2026-05-15T14:00:00.000Z', proposed: '2026-05-15T18:00:00.000Z', touches: [true, true] },                             // OVERNIGHT 15 22:00 -> 16 02:00 PHT
    { n: 5, kind: 'correct_time', snap: '2026-05-05T01:00:00.000Z', proposed: '2026-05-05T02:00:00.000Z', status: 'reverted', touches: [true, false] },  // reverted: on the card, not in the count
    { n: 6, kind: 'add_end', snap: '2026-05-16T01:00:00.000Z', proposed: '2026-05-16T09:00:00.000Z', touches: [false, true] },                           // SAME-DAY May 16: 16-31 only
    { n: 7, kind: 'trash', snap: '2026-05-15T16:00:00.000Z', touches: [false, true] },                                                                    // May 16 00:00 PHT (UTC date is the 15th)
    { n: 8, kind: 'add_start', snap: '2026-05-15T09:00:00.000Z', proposed: '2026-05-15T01:00:00.000Z', touches: [true, false] },                         // SAME-DAY May 15 (Start added before the End)
  ]
  const rows = SPECS.map((s) => {
    const effective = s.reviewer ?? s.proposed
    const adds = s.kind === 'add_end' || s.kind === 'add_start'
    return correction(s.n, {
      kind: s.kind, status: s.status ?? 'applied', proposed_at: s.proposed ?? null, reviewer_proposed_at: s.reviewer ?? null,
      target_snapshot: { id: uid(s.n), ...at(s.snap) }, before: adds ? [] : [{ id: uid(s.n), ...at(s.snap) }],
      after: [{ id: uid(s.n), ...at(effective ?? s.snap) }],   // the committed image: the effective time (trash: the target itself)
      ...(s.status === 'reverted' ? { reverted_by: ADMIN_B, reverted_at: TS(90), revert_reason: 'x' } : {}),
    })
  })
  const fake = () => fakeAdmin({ tables: tables({ sa_soundoff_corrections: rows, sa_soundoffs: SPECS.map((s) => soundoff(s.n)) }) })
  const PERIODS = [PERIOD_1, PERIOD_2]
  // ORACLE: PHT dates of the stored images' instants (+ the target snapshot for add_*), tested against the period's own dates
  const oracleTouches = (stored: Row, i: number): boolean => {
    const imgs = [...((stored.before as { submitted_at: string }[]) ?? []), ...((stored.after as { submitted_at: string }[]) ?? [])].map((x) => x.submitted_at)
    if (stored.kind === 'add_end' || stored.kind === 'add_start') imgs.push((stored.target_snapshot as { submitted_at: string }).submitted_at)
    return imgs.some((iso) => { const day = phtDateOf(iso); return PERIODS[i].start_date <= day && day <= PERIODS[i].end_date })
  }
  const WINDOWS = [{ start: '2026-05-01', end: '2026-05-15', ids: [1, 2, 3, 4, 5, 8], queue: 5 }, { start: '2026-05-16', end: '2026-05-31', ids: [3, 4, 6, 7], queue: 4 }]

  it('the fixture is honest: every row is a VALID correction (the apply RPC shape rule), each stored AFTER image is the committed time, and the hand-written touches match the image oracle', () => {
    const H = 3_600_000
    for (const s of SPECS) {
      const stored = rows[s.n - 1]
      expect([0, 1].map((i) => oracleTouches(stored, i)), `spec ${s.n}`).toEqual(s.touches)
      const T = Date.parse((s.reviewer ?? s.proposed) as string)
      const S = Date.parse(s.snap)
      if (s.proposed) expect((stored.after as { submitted_at: string }[])[0].submitted_at).toBe(s.reviewer ?? s.proposed)
      // 20261010100100:217-220 (the adjusted RPC applies the same checks to the reviewer time)
      if (s.kind === 'add_end') expect(T > S && T <= S + 24 * H, `spec ${s.n} add_end shape`).toBe(true)
      if (s.kind === 'add_start') expect(T < S && T >= S - 24 * H, `spec ${s.n} add_start shape`).toBe(true)
      if (s.kind === 'correct_time') expect(T !== S && Math.abs(T - S) <= 48 * H, `spec ${s.n} correct_time shape`).toBe(true)
      if (s.proposed && s.reviewer) expect(Date.parse(s.proposed) !== Date.parse(s.reviewer), `spec ${s.n} really adjusted`).toBe(true)
    }
  })
  it('the card lists exactly the fixes the oracle says touch the period (applied AND reverted), with the explicit ids', async () => {
    const f = fake()
    for (const w of WINDOWS) {
      const r = await loadDmcFixes(f.client, { saId: SA, periodStart: w.start, periodEnd: w.end })
      expect(r.ok && r.items.map((i) => i.id).sort()).toEqual(w.ids.map((n) => uid(1000 + n)).sort())
    }
  })
  it('the queue count is the applied subset of the same fixes, with explicit counts (5 and 4)', async () => {
    const m = await loadAppliedFixCounts(fake().client, [{ saId: SA, periodId: 'p1' }, { saId: SA, periodId: 'p2' }])
    expect([m.get(appliedFixKey(SA, 'p1')), m.get(appliedFixKey(SA, 'p2'))]).toEqual(WINDOWS.map((w) => w.queue))
    // and equals the oracle: touches AND applied
    expect([0, 1].map((i) => rows.filter((r) => r.status === 'applied' && oracleTouches(r, i)).length)).toEqual([5, 4])
  })
})
