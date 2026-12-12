import { describe, it, expect, vi, beforeEach } from 'vitest'

const loadStrictLedgersForPairs = vi.fn()
vi.mock('@/lib/sa-payroll/ledger-batch', async (orig) => ({
  ...(await orig<typeof import('@/lib/sa-payroll/ledger-batch')>()),
  loadStrictLedgersForPairs: (...a: unknown[]) => loadStrictLedgersForPairs(...a),
}))

const dayData = vi.hoisted(() => ({ real: null as null | ((...a: unknown[]) => Promise<unknown>), realBuild: null as null | ((...a: unknown[]) => unknown) }))
const fetchDayRowsSpy = vi.fn()
const buildDayVisitsSpy = vi.fn()
vi.mock('@/lib/sa-payroll/day-data', async (orig) => {
  const actual = await orig<typeof import('@/lib/sa-payroll/day-data')>()
  dayData.real = actual.fetchDayRows as never
  dayData.realBuild = actual.buildDayVisits as never
  return { ...actual, fetchDayRows: (...a: unknown[]) => fetchDayRowsSpy(...a), buildDayVisits: (...a: unknown[]) => buildDayVisitsSpy(...a) }
})

import { memorySupabase } from './helpers/memory-supabase'
import { buildDayVisits, type DayRows } from '@/lib/sa-payroll/day-data'
import { DAY_FINGERPRINT_VERSION, fingerprintDay } from '@/lib/sa-payroll/day-fingerprint'
import { dayFetchBoundsFor } from '@/lib/sa-payroll/approved-day-drift'
import type { LedgerSummary } from '@/lib/sa-payroll/duty-ledger'
import { saLedgerPairKey } from '@/lib/sa-payroll/ledger-batch'
import { LEDGER_FINGERPRINT_VERSION } from '@/lib/sa-payroll/ledger-fingerprint'
import {
  judgeDrift, scanApprovedDrift, scanApprovedDriftCached, resetApprovedDriftCache, approvedWindows,
  isSystemicDrift, driftItems, DRIFT_COLLAPSE_AT, DRIFT_ALL_MIN, type DriftedDmc,
} from '@/lib/sa-payroll/approved-drift'
import { SA_PAYROLL_ADMIN_PATH, SA_INCOMPLETE_DRILL_PATH } from '@/lib/sa-payroll/anomaly-paths'
import type { DmcRowWithReview } from '@/lib/sa-payroll/compliance-inputs'

vi.spyOn(console, 'error').mockImplementation(() => {})

const FP = 'a'.repeat(64), OTHER = 'b'.repeat(64)
const stored = (over: Record<string, unknown> = {}) => ({
  id: 'dmc-1', sa_id: 'sa-1', review_status: 'approved', payroll_period_id: 'p6', reviewer_id: 'boss',
  source_fingerprint: FP, approved_fingerprint: FP, fingerprint_version: LEDGER_FINGERPRINT_VERSION,
  total_mcdo_hours: '40.00', total_operation_hours: '40.00', total_admin_hours: '6.50', ...over,
})
const viewRow = (over: Partial<DmcRowWithReview> = {}): DmcRowWithReview => ({
  id: 'dmc-1', sa_id: 'sa-1', period_start: '2026-05-16', period_end: '2026-05-31',
  review_status: 'approved', submitted_at: '2026-06-02T00:00:00Z', reviewed_at: '2026-06-03T00:00:00Z', ...over,
}) as DmcRowWithReview
const periods = [{ id: 'p6', period_code: '1026', start_date: '2026-05-16', end_date: '2026-05-31' }]   // canonical rows only, as loadComplianceInputs hands them over
const ledger = (fp: string, mins = { mcdo: 2400, operation: 2400, admin: 390 }) => ({
  fingerprint: fp, fingerprintVersion: LEDGER_FINGERPRINT_VERSION,
  summary: { duties: [], openDuties: [], dayOffs: [], coverUps: [], activities: [], totals: { bucketMins: mins } },
})
const KEY = saLedgerPairKey({ saId: 'sa-1', periodStart: '2026-05-16', periodEnd: '2026-05-31' })
const mem = (rows: Record<string, unknown>[], fail = false) =>
  memorySupabase({ sa_payroll_dmcs: rows }, { fail: fail ? [{ table: 'sa_payroll_dmcs' }] : [] }).client

const okScan = (over: Record<string, unknown> = {}) => ({
  status: 'ok' as const, drifted: [] as DriftedDmc[], legacyCount: 0, checked: 0, dayChecked: 0, dayLegacyCount: 0, dayUnverifiableCount: 0, dayUnverifiable: [], ...over,
})

beforeEach(() => {
  loadStrictLedgersForPairs.mockReset(); resetApprovedDriftCache()
  fetchDayRowsSpy.mockReset(); fetchDayRowsSpy.mockImplementation((...a: unknown[]) => dayData.real!(...a))
  buildDayVisitsSpy.mockReset(); buildDayVisitsSpy.mockImplementation((...a: unknown[]) => dayData.realBuild!(...a))
})

describe('judgeDrift', () => {
  const dmc = (over: Record<string, unknown> = {}) => ({ ...stored(over), period_start: '2026-05-16', period_end: '2026-05-31' }) as never
  it('same fingerprint and hours → ok', () => { expect(judgeDrift(dmc(), ledger(FP) as never)).toEqual({ kind: 'ok' }) })
  it('a different current fingerprint → drifted, with the old and new totals', () => {
    expect(judgeDrift(dmc(), ledger(OTHER, { mcdo: 2400, operation: 2700, admin: 390 }) as never))
      .toEqual({ kind: 'drifted', storedHours: 86.5, currentHours: 91.5 })
  })
  it('compares approved_fingerprint, NOT source_fingerprint (they only coincide today)', () => {
    expect(judgeDrift(dmc({ source_fingerprint: FP, approved_fingerprint: OTHER }), ledger(FP) as never).kind).toBe('drifted')
    expect(judgeDrift(dmc({ source_fingerprint: OTHER, approved_fingerprint: FP }), ledger(FP) as never).kind).toBe('ok')
  })
  it('equal fingerprint but the stored hours no longer equal what we would pay → drifted (engine changed without a version bump)', () => {
    expect(judgeDrift(dmc({ total_operation_hours: '38.00' }), ledger(FP) as never).kind).toBe('drifted')
  })
  it('no approved_fingerprint, or an older fingerprint_version → legacy (never drift)', () => {
    expect(judgeDrift(dmc({ approved_fingerprint: null }), ledger(OTHER) as never)).toEqual({ kind: 'legacy' })
    expect(judgeDrift(dmc({ fingerprint_version: LEDGER_FINGERPRINT_VERSION - 1 }), ledger(OTHER) as never)).toEqual({ kind: 'legacy' })
  })
  it('a DMC that passes the scan\'s `checkable` guard is never legacy, so the scan\'s defensive dayLegacy bump cannot be reached through it', () => {
    for (const current of [undefined, ledger(FP), ledger(OTHER)]) expect(judgeDrift(dmc(), current as never).kind).not.toBe('legacy')
  })
  it('no current ledger for a checkable DMC → unavailable', () => { expect(judgeDrift(dmc(), undefined)).toEqual({ kind: 'unavailable' }) })
})

describe('approvedWindows', () => {
  it('keeps approved rows with a window; counts an approved row WITHOUT one as unlocated (unknown), never silently dropped', () => {
    const r = approvedWindows([viewRow(), viewRow({ id: 'p', review_status: 'pending' }), viewRow({ id: 'x', period_start: null as never })])
    expect(r.windows.map((w) => w.id)).toEqual(['dmc-1'])
    expect(r.unlocated).toBe(1)
  })
})

describe('scanApprovedDrift', () => {
  it('drift detected: the DMC is listed with its period code and totals; the loader is asked ONLY about the approved window, once', async () => {
    loadStrictLedgersForPairs.mockResolvedValue(new Map([[KEY, ledger(OTHER, { mcdo: 2400, operation: 2700, admin: 390 })]]))
    const r = await scanApprovedDrift(mem([stored()]), { dmcRows: [viewRow()], periods })
    expect(r).toEqual(okScan({ checked: 1, dayLegacyCount: 1, drifted: [{
      dmcId: 'dmc-1', saId: 'sa-1', periodCode: '1026', periodStart: '2026-05-16', periodEnd: '2026-05-31', storedHours: 86.5, currentHours: 91.5,
      ledgerChanged: true, changedDays: [],
    }] }))
    expect(loadStrictLedgersForPairs).toHaveBeenCalledTimes(1)
    expect(loadStrictLedgersForPairs.mock.calls[0][1]).toEqual([{ saId: 'sa-1', periodStart: '2026-05-16', periodEnd: '2026-05-31' }])
  })

  it('drift NOT detected: unchanged inputs → no items', async () => {
    loadStrictLedgersForPairs.mockResolvedValue(new Map([[KEY, ledger(FP)]]))
    expect(await scanApprovedDrift(mem([stored()]), { dmcRows: [viewRow()], periods })).toEqual(okScan({ checked: 1, dayLegacyCount: 1 }))
  })

  it('unavailable: the strict loader throws → unavailable (never "no drift")', async () => {
    loadStrictLedgersForPairs.mockRejectedValue(new Error('LedgerUnavailableError'))
    expect(await scanApprovedDrift(mem([stored()]), { dmcRows: [viewRow()], periods })).toEqual({ status: 'unavailable' })
  })
  it('unavailable: the fingerprint-column read fails, a viewed DMC is missing from it, no admin client, or an approved row has no window', async () => {
    expect(await scanApprovedDrift(mem([stored()], true), { dmcRows: [viewRow()], periods })).toEqual({ status: 'unavailable' })
    expect(await scanApprovedDrift(mem([]), { dmcRows: [viewRow()], periods })).toEqual({ status: 'unavailable' })
    expect(await scanApprovedDrift(null, { dmcRows: [viewRow()], periods })).toEqual({ status: 'unavailable' })
    expect(await scanApprovedDrift(mem([stored()]), { dmcRows: [viewRow({ period_start: null as never })], periods })).toEqual({ status: 'unavailable' })
    expect(loadStrictLedgersForPairs).not.toHaveBeenCalled()
  })

  it('nothing approved in scope → ok, ZERO queries, and no admin client needed', async () => {
    const m = memorySupabase({ sa_payroll_dmcs: [stored()] })
    const rows = [viewRow({ review_status: 'pending' }), viewRow({ id: 'd2', review_status: 'denied' })]
    expect(await scanApprovedDrift(m.client, { dmcRows: rows, periods })).toEqual(okScan())
    expect(await scanApprovedDrift(null, { dmcRows: rows, periods })).toEqual(okScan())
    expect(m.calls).toEqual([])
    expect(loadStrictLedgersForPairs).not.toHaveBeenCalled()
  })

  it('legacy: approved with no approved_fingerprint / an older version is counted, not flagged, and not sent to the loader (a version bump must not flag everything)', async () => {
    const rows = [stored({ id: 'old-null', approved_fingerprint: null }), stored({ id: 'old-ver', fingerprint_version: LEDGER_FINGERPRINT_VERSION - 1 })]
    const r = await scanApprovedDrift(mem(rows), { dmcRows: [viewRow({ id: 'old-null' }), viewRow({ id: 'old-ver' })], periods })
    expect(r).toEqual(okScan({ legacyCount: 2, dayLegacyCount: 2 }))
    expect(loadStrictLedgersForPairs).not.toHaveBeenCalled()
  })

  it('a DMC sent back between the two reads (no longer approved) is skipped, not mistaken for legacy', async () => {
    const r = await scanApprovedDrift(mem([stored({ review_status: 'pending', approved_fingerprint: null })]), { dmcRows: [viewRow()], periods })
    expect(r).toEqual(okScan())
  })

  it('a DMC approved on the NON-canonical twin: its stored payroll_period_id is a period the canonical list does not contain, yet it is checked and its code resolves by WINDOW', async () => {
    loadStrictLedgersForPairs.mockResolvedValue(new Map([[KEY, ledger(OTHER)]]))
    const r = await scanApprovedDrift(mem([stored({ id: 'dmc-on-twin', payroll_period_id: 'p6-batch1-twin' })]), { dmcRows: [viewRow({ id: 'dmc-on-twin' })], periods })
    expect(r.status === 'ok' && r.drifted.map((d) => [d.dmcId, d.periodCode])).toEqual([['dmc-on-twin', '1026']])
  })
})

describe('scanApprovedDriftCached — the dashboard must not re-run the strict ledger on every render', () => {
  const run = (nowMs: number, opts?: { fresh?: boolean }) =>
    scanApprovedDriftCached(mem([stored()]), { dmcRows: [viewRow()], periods }, nowMs, opts)
  beforeEach(() => { loadStrictLedgersForPairs.mockResolvedValue(new Map([[KEY, ledger(OTHER)]])) })

  it('a second call inside the TTL reuses the result; after the TTL it recomputes', async () => {
    await run(1_000); await run(30_000)
    expect(loadStrictLedgersForPairs).toHaveBeenCalledTimes(1)
    await run(61_001)
    expect(loadStrictLedgersForPairs).toHaveBeenCalledTimes(2)
  })
  it('concurrent calls share one in-flight scan', async () => {
    await Promise.all([run(1_000), run(1_001), run(1_002)])
    expect(loadStrictLedgersForPairs).toHaveBeenCalledTimes(1)
  })
  it('`unavailable` is never cached (the next render retries)', async () => {
    loadStrictLedgersForPairs.mockRejectedValueOnce(new Error('down'))
    expect((await run(1_000)).status).toBe('unavailable')
    expect((await run(1_500)).status).toBe('ok')
  })
  it('`fresh` bypasses the cache (the drill page), and a changed approved set misses', async () => {
    await run(1_000); await run(1_100, { fresh: true })
    expect(loadStrictLedgersForPairs).toHaveBeenCalledTimes(2)
    await scanApprovedDriftCached(mem([stored(), stored({ id: 'dmc-2' })]), { dmcRows: [viewRow(), viewRow({ id: 'dmc-2' })], periods }, 1_200)
    expect(loadStrictLedgersForPairs).toHaveBeenCalledTimes(3)
  })
  it('a HUNG in-flight scan is shared only until its TTL passes; after that the next render starts a new scan', async () => {
    loadStrictLedgersForPairs.mockImplementationOnce(() => new Promise(() => {}))   // never settles
    void run(1_000)
    await vi.waitFor(() => expect(loadStrictLedgersForPairs).toHaveBeenCalledTimes(1))
    void run(30_000)                                                                // inside the TTL: shares the dead promise
    await new Promise((r) => setTimeout(r, 20))
    expect(loadStrictLedgersForPairs).toHaveBeenCalledTimes(1)
    const scan = await run(61_001)                                                  // past the TTL: a fresh scan, not the dead one
    expect(loadStrictLedgersForPairs).toHaveBeenCalledTimes(2)
    expect(scan.status).toBe('ok')
  })
  it('an OLD scan settling after a `fresh` call leaves the fresh entry in place (no overwrite, no delete)', async () => {
    let releaseOld!: (m: Map<string, unknown>) => void
    loadStrictLedgersForPairs.mockImplementationOnce(() => new Promise((r) => { releaseOld = r }))
    const old = run(1_000)                                                          // slow scan, will report DRIFT once released
    await vi.waitFor(() => expect(loadStrictLedgersForPairs).toHaveBeenCalledTimes(1))
    loadStrictLedgersForPairs.mockResolvedValueOnce(new Map([[KEY, ledger(FP)]]))   // the fresh scan sees NO drift
    const fresh = await run(2_000, { fresh: true })
    expect(fresh.status === 'ok' && fresh.drifted.length).toBe(0)
    releaseOld(new Map([[KEY, ledger(OTHER)]]))
    const oldScan = await old
    expect(oldScan.status === 'ok' && oldScan.drifted.length).toBe(1)           // the old caller still gets its own answer
    const later = await run(3_000)                                                  // served from cache: the FRESH entry, not the old scan
    expect(loadStrictLedgersForPairs).toHaveBeenCalledTimes(2)
    expect(later.status === 'ok' && later.drifted.length).toBe(0)
  })
  it('nothing approved is never cached and never touches the client', async () => {
    const m = memorySupabase({ sa_payroll_dmcs: [] })
    expect((await scanApprovedDriftCached(m.client, { dmcRows: [viewRow({ review_status: 'pending' })], periods }, 1_000)).status).toBe('ok')
    expect(m.calls).toEqual([])
  })
})

const drifted = (n: number): DriftedDmc[] => Array.from({ length: n }, (_, i) => ({
  dmcId: `d${i}`, saId: `sa-${i}`, periodCode: '0926', periodStart: '2026-05-01', periodEnd: '2026-05-15', storedHours: 86.5, currentHours: 91.5,
  ledgerChanged: true, changedDays: [],
}))

describe('isSystemicDrift — a settings change moves EVERY approved DMC', () => {
  const ok = (d: number, checked: number) => okScan({ drifted: drifted(d), checked })
  it('more than DRIFT_COLLAPSE_AT drifted DMCs is systemic; exactly the threshold is not', () => {
    expect(isSystemicDrift(ok(DRIFT_COLLAPSE_AT + 1, 100))).toBe(true)
    expect(isSystemicDrift(ok(DRIFT_COLLAPSE_AT, 100))).toBe(false)
  })
  it('every checked DMC drifted, with at least DRIFT_ALL_MIN checked, is systemic; fewer checked, or one that did not drift, is not', () => {
    expect(isSystemicDrift(ok(DRIFT_ALL_MIN, DRIFT_ALL_MIN))).toBe(true)
    expect(isSystemicDrift(ok(DRIFT_ALL_MIN - 1, DRIFT_ALL_MIN - 1))).toBe(false)
    expect(isSystemicDrift(ok(DRIFT_ALL_MIN, DRIFT_ALL_MIN + 1))).toBe(false)
  })
  it('nothing drifted is never systemic', () => { expect(isSystemicDrift(ok(0, 0))).toBe(false) })
})

describe('driftItems', () => {
  const one: DriftedDmc = { dmcId: 'dmc-1', saId: 'sa-1', periodCode: '0926', periodStart: '2026-05-01', periodEnd: '2026-05-15', storedHours: 86.5, currentHours: 91.5, ledgerChanged: true, changedDays: [] }
  it('"Approved payroll changed after approval: <code> (old → new)" linking to the DMC page', () => {
    expect(driftItems([one], new Map([['sa-1', 'Claro']]))).toEqual([{
      id: 'drift:dmc-1', name: 'Claro', subText: 'Approved payroll changed after approval: 0926 (86.5h → 91.5h)',
      href: `${SA_PAYROLL_ADMIN_PATH}/dmc-1`, severity: 'danger',
    }])
  })
  it('same total, different inputs reads "total still …" and an unknown SA gets the fallback name', () => {
    const [it1] = driftItems([{ ...one, saId: 'sa-9', storedHours: 86.5, currentHours: 86.5 }], new Map())
    expect(it1.name).toBe('(unknown SA)')
    expect(it1.subText).toBe('Approved payroll changed after approval: 0926 (total still 86.5h)')
  })
  it('collapse: ONE systemic item (counts N, says "likely a settings change", links to the drill page); without collapse every DMC is listed', () => {
    const many = drifted(12)
    const collapsed = driftItems(many, new Map(), { collapse: true })
    expect(collapsed).toEqual([{
      id: 'drift:systemic', name: 'Approved payrolls',
      subText: '12 approved DMCs changed after approval — likely a settings change or a data correction',
      href: SA_INCOMPLETE_DRILL_PATH, severity: 'danger',
    }])
    expect(driftItems(many, new Map())).toHaveLength(12)
    expect(driftItems([], new Map(), { collapse: true })).toEqual([])
  })
})

// ── Day-level post-approval drift (Task 20) ─────────────────────────────────────────────────────────────────────────────
const DAY_SUMMARY = ledger(FP).summary as unknown as LedgerSummary
const emptyRows: DayRows = { sp: [], spPs: [], det: [], detPs: [], other: [], incidents: [], soundoffs: [] }
const spRow = (id: string, submitted_at: string, finding: string, mins = 30) =>
  ({ id, sa_id: 'sa-1', deleted_at: null, submitted_at, time_spent_mins: mins, store_id: 'd1', detachments: { name: 'McDo A' }, rm_mic_concerns: finding })
const W = { start: '2026-05-16', end: '2026-05-31' }
const D3 = '2026-05-19', D5 = '2026-05-21'
const visitsOf = (sp: unknown[], w = W) => buildDayVisits({ ...emptyRows, sp: sp as never[] }, w.start, w.end)
const tickRow = (dmcId: string, day: string, v: ReturnType<typeof visitsOf>, over: Record<string, unknown> = {}) => ({
  id: `t-${dmcId}-${day}-${over.reviewed_by ?? 'boss'}`, dmc_id: dmcId, work_date: day, reviewed_by: 'boss',
  day_fingerprint: fingerprintDay(DAY_SUMMARY, v.get(day) ?? [], day), day_fingerprint_version: DAY_FINGERPRINT_VERSION, ...over,
})
const ORIG = [spRow('v3', '2026-05-19T02:00:00Z', 'old'), spRow('v5', '2026-05-21T02:00:00Z', 'steady')]
const CHANGED = [spRow('v3', '2026-05-19T02:00:00Z', 'NEW finding'), spRow('v5', '2026-05-21T02:00:00Z', 'steady')]
const ticksFor = (dmcId: string, v = visitsOf(ORIG)) => [tickRow(dmcId, D3, v), tickRow(dmcId, D5, v)]
const world = (o: { dmcs?: Record<string, unknown>[]; ticks?: Record<string, unknown>[]; sp?: unknown[]; failTicks?: (f: { range: [number, number] | null }) => boolean }) =>
  memorySupabase({
    sa_payroll_dmcs: o.dmcs ?? [stored()], sa_payroll_day_reviews: o.ticks ?? [], sa_inspections_sp: (o.sp ?? ORIG) as never[],
  }, { fail: o.failTicks ? [{ table: 'sa_payroll_day_reviews', when: (f) => o.failTicks!(f) }] : [] })
const scan = (m: { client: never }, rows = [viewRow()]) => scanApprovedDrift(m.client, { dmcRows: rows, periods })

describe('scanApprovedDrift: day-level drift', () => {
  beforeEach(() => { loadStrictLedgersForPairs.mockResolvedValue(new Map([[KEY, ledger(FP)]])) })

  it('(h) ledger unchanged, one ticked day changed: ONE entry, ledgerChanged false, the day listed, hours equal', async () => {
    const r = await scan(world({ ticks: ticksFor('dmc-1'), sp: CHANGED }))
    expect(r).toEqual(okScan({ checked: 1, dayChecked: 1, drifted: [{
      dmcId: 'dmc-1', saId: 'sa-1', periodCode: '1026', periodStart: W.start, periodEnd: W.end, storedHours: 86.5, currentHours: 86.5,
      ledgerChanged: false, changedDays: [D3],
    }] }))
  })
  it('every approver tick still current -> no drift, the DMC counts as day-checked', async () => {
    expect(await scan(world({ ticks: ticksFor('dmc-1') }))).toEqual(okScan({ checked: 1, dayChecked: 1 }))
  })
  it('a store RENAME after approval (same store_id, new detachments.name) is no day drift', async () => {
    const renamed = ORIG.map((r) => ({ ...r, detachments: { name: 'McDo A (renamed)' } }))
    expect(await scan(world({ ticks: ticksFor('dmc-1'), sp: renamed }))).toEqual(okScan({ checked: 1, dayChecked: 1 }))
  })
  it('(i) ledger AND a day changed: still one entry, both facts, the ledger hours differ', async () => {
    loadStrictLedgersForPairs.mockResolvedValue(new Map([[KEY, ledger(OTHER, { mcdo: 2400, operation: 2700, admin: 390 })]]))
    const r = await scan(world({ ticks: ticksFor('dmc-1'), sp: CHANGED }))
    expect(r.status === 'ok' && r.drifted).toEqual([expect.objectContaining({ dmcId: 'dmc-1', ledgerChanged: true, changedDays: [D3], storedHours: 86.5, currentHours: 91.5 })])
  })
  it('a ledger-only change is unchanged by the day check: ledgerChanged true, changedDays empty', async () => {
    loadStrictLedgersForPairs.mockResolvedValue(new Map([[KEY, ledger(OTHER)]]))
    const r = await scan(world({ ticks: ticksFor('dmc-1') }))
    expect(r.status === 'ok' && r.drifted.map((d) => [d.ledgerChanged, d.changedDays])).toEqual([[true, []]])
  })
  it('(j) fetchDayRows fails (or throws) -> unavailable, never "no drift"', async () => {
    fetchDayRowsSpy.mockResolvedValue({ ok: false })
    expect(await scan(world({ ticks: ticksFor('dmc-1'), sp: CHANGED }))).toEqual({ status: 'unavailable' })
    fetchDayRowsSpy.mockRejectedValue(new Error('boom'))
    expect(await scan(world({ ticks: ticksFor('dmc-1'), sp: CHANGED }))).toEqual({ status: 'unavailable' })
  })
  it('a THROW in the day section (hash/clip), not just a failed read, makes the scan unavailable: constant log, never a rejected promise', async () => {
    const m = world({ ticks: ticksFor('dmc-1'), sp: CHANGED })
    buildDayVisitsSpy.mockImplementation(() => { throw new Error('boom') })
    await expect(scan(m)).resolves.toEqual({ status: 'unavailable' })
    expect(console.error).toHaveBeenCalledWith('[sa-payroll] approved-drift check unavailable: day check failed', expect.any(Error))
  })
  it('(k) a failed tick page (page 2) -> unavailable', async () => {
    const many = Array.from({ length: 1100 }, (_, i) => tickRow('dmc-1', D3, visitsOf(ORIG), { reviewed_by: `other-${String(i).padStart(5, '0')}` }))
    const m = world({ ticks: [...many, ...ticksFor('dmc-1')], failTicks: (f) => f.range?.[0] === 1000 })
    expect(await scan(m)).toEqual({ status: 'unavailable' })
    expect(fetchDayRowsSpy).not.toHaveBeenCalled()
  })
  it('(l) more than 1000 tick rows, the approver\'s changed tick only on page 2 -> detected', async () => {
    const many = Array.from({ length: 1100 }, (_, i) => tickRow('dmc-1', D3, visitsOf(ORIG), { reviewed_by: `aaa-${String(i).padStart(5, '0')}` }))
    const m = world({ ticks: [...many, ...ticksFor('dmc-1')], sp: CHANGED })       // 'boss' sorts after 'aaa-…': it is on the second page
    const r = await scan(m)
    expect(r.status === 'ok' && r.drifted.map((d) => d.changedDays)).toEqual([[D3]])
    expect(m.calls.filter((c) => c.table === 'sa_payroll_day_reviews').map((c) => c.range)).toEqual([[0, 999], [1000, 1999]])
  })
  it('(m) no approver ticks anywhere -> ZERO visit reads (legacy, unverifiable and others-only alike)', async () => {
    const legacy = await scan(world({ ticks: [] }))
    const others = await scan(world({ ticks: ticksFor('dmc-1').map((t) => ({ ...t, reviewed_by: 'someone' })) }))
    const removed = await scan(world({ dmcs: [stored({ reviewer_id: null })], ticks: ticksFor('dmc-1') }))
    expect(legacy).toEqual(okScan({ checked: 1, dayLegacyCount: 1 }))
    expect(others).toMatchObject({ dayUnverifiableCount: 1, dayUnverifiable: [{ dmcId: 'dmc-1', saId: 'sa-1', periodCode: '1026', reason: 'no_approver_ticks' }] })
    expect(removed).toMatchObject({ dayUnverifiableCount: 1, dayUnverifiable: [{ dmcId: 'dmc-1', reason: 'approver_removed' }] })
    expect(fetchDayRowsSpy).not.toHaveBeenCalled()
  })
  it('an unverifiable DMC does not stop the scan: the others are still checked and reported', async () => {
    const dmcs = [stored({ id: 'dmc-gone', reviewer_id: null }), stored({ id: 'dmc-2' })]
    loadStrictLedgersForPairs.mockResolvedValue(new Map([[KEY, ledger(FP)]]))
    const r = await scan(world({ dmcs, ticks: [...ticksFor('dmc-gone'), ...ticksFor('dmc-2')], sp: CHANGED }), [viewRow({ id: 'dmc-gone' }), viewRow({ id: 'dmc-2' })])
    expect(r.status === 'ok' && [r.dayUnverifiableCount, r.dayChecked, r.drifted.map((d) => d.dmcId)]).toEqual([1, 1, ['dmc-2']])
  })
  it('a DMC with approver ticks that is not ledger-checkable is day-legacy and never reaches the visit load', async () => {
    const r = await scan(world({ dmcs: [stored({ approved_fingerprint: null })], ticks: ticksFor('dmc-1'), sp: CHANGED }))
    expect(r).toEqual(okScan({ legacyCount: 1, dayLegacyCount: 1 }))
    expect(fetchDayRowsSpy).not.toHaveBeenCalled()
  })
  it('(n) two DMCs of one SA: ONE fetchDayRows over the UNION bounds, each DMC judged on its own clipped rows (Codex\'s legacy SP row stays out of the earlier one)', async () => {
    const A = { start: '2026-05-01', end: '2026-05-15' }
    const keyA = saLedgerPairKey({ saId: 'sa-1', periodStart: A.start, periodEnd: A.end })
    loadStrictLedgersForPairs.mockResolvedValue(new Map([[KEY, ledger(FP)], [keyA, ledger(FP)]]))
    // submitted exactly at A's endIso (not A's row), 2880 min -> starts May 15 00:00Z = May 15 PHT, which an unclipped union would put into A's May 15
    const codex = spRow('codex', '2026-05-17T00:00:00Z', 'late', 2880)
    const sp = [...ORIG, codex]
    const vA = visitsOf([], A)                                                          // what A's own query returned when it was ticked: nothing
    const dmcs = [stored({ id: 'dmc-a' }), stored({ id: 'dmc-b' })]
    const ticks = [tickRow('dmc-a', '2026-05-15', vA), ...ticksFor('dmc-b', visitsOf(sp, W))]
    const rows = [viewRow({ id: 'dmc-a', period_start: A.start, period_end: A.end }), viewRow({ id: 'dmc-b' })]
    const r = await scanApprovedDrift(world({ dmcs, ticks, sp }).client, { dmcRows: rows, periods: [...periods, { id: 'p5', period_code: '0526', start_date: A.start, end_date: A.end }] })
    expect(fetchDayRowsSpy).toHaveBeenCalledTimes(1)
    expect(fetchDayRowsSpy.mock.calls[0][1]).toBe('sa-1')
    expect(fetchDayRowsSpy.mock.calls[0][2]).toEqual(dayFetchBoundsFor([{ periodStart: A.start, periodEnd: A.end }, { periodStart: W.start, periodEnd: W.end }]))
    expect(r.status === 'ok' && [r.dayChecked, r.drifted]).toEqual([2, []])
  })
  it('(q) a LATE dated SP visit (visit_date inside B, submitted after B\'s endIso), SA with two DMCs: found by the union fetch and judged in B only; A shows no drift', async () => {
    const A = { start: '2026-05-01', end: '2026-05-15' }
    const keyA = saLedgerPairKey({ saId: 'sa-1', periodStart: A.start, periodEnd: A.end })
    loadStrictLedgersForPairs.mockResolvedValue(new Map([[KEY, ledger(FP)], [keyA, ledger(FP)]]))
    const LATE = '2026-05-20'
    const late = {
      id: 'late', sa_id: 'sa-1', deleted_at: null, submitted_at: '2026-06-05T00:00:00Z', visit_date: LATE, end_date: LATE,
      start_time: '10:00:00', end_time: '11:30:00', time_spent_mins: 90, store_id: 'd1', detachments: { name: 'McDo A' }, rm_mic_concerns: 'late',
    }
    const dmcs = [stored({ id: 'dmc-a' }), stored({ id: 'dmc-b' })]
    const rows = [viewRow({ id: 'dmc-a', period_start: A.start, period_end: A.end }), viewRow({ id: 'dmc-b' })]
    const pers = [...periods, { id: 'p5', period_code: '0526', start_date: A.start, end_date: A.end }]
    const tickA = tickRow('dmc-a', '2026-05-15', visitsOf([], A))
    // B's approver ticked the day WITH the late visit (the approve gate's own query found it by visit_date): still current.
    const same = await scanApprovedDrift(world({ dmcs, ticks: [tickA, tickRow('dmc-b', LATE, visitsOf([late], W))], sp: [late] }).client, { dmcRows: rows, periods: pers })
    expect(fetchDayRowsSpy).toHaveBeenCalledTimes(1)
    expect(same.status === 'ok' && [same.dayChecked, same.drifted]).toEqual([2, []])
    // Ticked BEFORE the visit existed: B drifts on that day, and only B.
    const added = await scanApprovedDrift(world({ dmcs, ticks: [tickA, tickRow('dmc-b', LATE, visitsOf([], W))], sp: [late] }).client, { dmcRows: rows, periods: pers })
    expect(added.status === 'ok' && added.drifted.map((d) => [d.dmcId, d.changedDays])).toEqual([['dmc-b', [LATE]]])
  })
  it('SAs are loaded separately, each over its own union', async () => {
    const dmcs = [stored({ id: 'dmc-a' }), stored({ id: 'dmc-c', sa_id: 'sa-2' })]
    loadStrictLedgersForPairs.mockResolvedValue(new Map([[KEY, ledger(FP)], [saLedgerPairKey({ saId: 'sa-2', periodStart: W.start, periodEnd: W.end }), ledger(FP)]]))
    const ticks = [...ticksFor('dmc-a'), tickRow('dmc-c', D3, visitsOf([]))]
    const rows = [viewRow({ id: 'dmc-a' }), viewRow({ id: 'dmc-c', sa_id: 'sa-2' })]
    await scanApprovedDrift(world({ dmcs, ticks }).client, { dmcRows: rows, periods })
    expect(fetchDayRowsSpy.mock.calls.map((c) => c[1]).sort()).toEqual(['sa-1', 'sa-2'])
  })
})

describe('scanApprovedDriftCached: day verdicts', () => {
  beforeEach(() => { loadStrictLedgersForPairs.mockResolvedValue(new Map([[KEY, ledger(FP)]])) })
  const run = (m: { client: never }, nowMs: number, opts?: { fresh?: boolean }) =>
    scanApprovedDriftCached(m.client, { dmcRows: [viewRow()], periods }, nowMs, opts)
  const drift = (r: Awaited<ReturnType<typeof run>>) => (r.status === 'ok' ? r.drifted.map((d) => d.changedDays) : r.status)

  it('(p) same approver: send-back + re-tick of the changed content + re-approve inside the TTL still shows the OLD verdict (<= 60 s); after the TTL, or with fresh, the new one', async () => {
    const dmcs = [stored()]; const ticks = ticksFor('dmc-1')
    const m = world({ dmcs, ticks, sp: CHANGED })
    expect(drift(await run(m, 1_000))).toEqual([[D3]])
    ticks.splice(0, ticks.length, ...ticksFor('dmc-1', visitsOf(CHANGED)))           // the approver re-ticked the new content and re-approved
    expect(drift(await run(m, 30_000))).toEqual([[D3]])                              // cached: documented lag
    expect(drift(await run(m, 61_001))).toEqual([])
    ticks.splice(0, ticks.length, ...ticksFor('dmc-1'))
    expect(drift(await run(m, 61_500))).toEqual([])                                  // cached again
    expect(drift(await run(m, 61_600, { fresh: true }))).toEqual([[D3]])             // fresh bypasses
  })
  it('(p) different approver on the re-approval: the cache key is unchanged too, so the same rules apply', async () => {
    const dmcs = [stored()]; const ticks = ticksFor('dmc-1')
    const m = world({ dmcs, ticks, sp: CHANGED })
    expect(drift(await run(m, 1_000))).toEqual([[D3]])
    dmcs[0].reviewer_id = 'boss-2'
    ticks.splice(0, ticks.length, ...ticksFor('dmc-1', visitsOf(CHANGED)).map((t) => ({ ...t, reviewed_by: 'boss-2' })))
    expect(drift(await run(m, 30_000))).toEqual([[D3]])
    expect(drift(await run(m, 61_001))).toEqual([])
    dmcs[0].reviewer_id = 'boss-3'                                                    // an approver who ticked nothing
    expect(drift(await run(m, 61_500, { fresh: true }))).toEqual([])
    const last = await run(m, 61_600, { fresh: true })
    expect(last.status === 'ok' && last.dayUnverifiable.map((u) => u.reason)).toEqual(['no_approver_ticks'])
  })
  it('a tick-read failure is never cached', async () => {
    const m = world({ ticks: ticksFor('dmc-1'), failTicks: () => true })
    expect((await run(m, 1_000)).status).toBe('unavailable')
    expect((await run(world({ ticks: ticksFor('dmc-1') }), 1_500)).status).toBe('ok')
  })
})

describe('isSystemicDrift counts ledger-changed DMCs only', () => {
  const dmc = (i: number, ledgerChanged: boolean): DriftedDmc => ({ ...drifted(1)[0], dmcId: `x${i}`, ledgerChanged, changedDays: ledgerChanged ? [] : ['2026-05-03'] })
  const many = (ledger: number, dayOnly: number) => [...Array.from({ length: ledger }, (_, i) => dmc(i, true)), ...Array.from({ length: dayOnly }, (_, i) => dmc(100 + i, false))]
  it('(o) five day-only DMCs out of five checked are NOT "likely a settings change"; five ledger-changed out of five still are', () => {
    expect(isSystemicDrift(okScan({ drifted: many(0, DRIFT_ALL_MIN), checked: DRIFT_ALL_MIN }))).toBe(false)
    expect(isSystemicDrift(okScan({ drifted: many(DRIFT_ALL_MIN, 0), checked: DRIFT_ALL_MIN }))).toBe(true)
  })
  it('more than the collapse threshold of day-only DMCs is not systemic either; ledger-changed ones over it are', () => {
    expect(isSystemicDrift(okScan({ drifted: many(0, DRIFT_COLLAPSE_AT + 2), checked: 40 }))).toBe(false)
    expect(isSystemicDrift(okScan({ drifted: many(DRIFT_COLLAPSE_AT + 1, 3), checked: 40 }))).toBe(true)
  })
  it('day-only DMCs do not push a mixed set over the all-checked rule', () => {
    expect(isSystemicDrift(okScan({ drifted: many(3, 2), checked: 5 }))).toBe(false)
  })
})

describe('driftItems: day-level copy and hrefs', () => {
  const base: DriftedDmc = { dmcId: 'dmc-1', saId: 'sa-1', periodCode: '0926', periodStart: '2026-11-01', periodEnd: '2026-11-15', storedHours: 86.5, currentHours: 86.5, ledgerChanged: false, changedDays: ['2026-11-03'] }
  const names = new Map([['sa-1', 'Claro']])
  it('days only: "Approved payroll: days changed after approval: <code> — Nov 3, Nov 5"; one day links to that day page, several to the DMC', () => {
    expect(driftItems([base], names)).toEqual([{
      id: 'drift:dmc-1', name: 'Claro', subText: 'Approved payroll: days changed after approval: 0926 — Nov 3',
      href: `${SA_PAYROLL_ADMIN_PATH}/dmc-1/day/2026-11-03`, severity: 'danger',
    }])
    const [two] = driftItems([{ ...base, changedDays: ['2026-11-03', '2026-11-05'] }], names)
    expect(two.subText).toBe('Approved payroll: days changed after approval: 0926 — Nov 3, Nov 5')
    expect(two.href).toBe(`${SA_PAYROLL_ADMIN_PATH}/dmc-1`)
  })
  it('ledger + days: the ledger text plus " · days changed: …", linking to the DMC page even for one day', () => {
    const [it1] = driftItems([{ ...base, ledgerChanged: true, storedHours: 86.5, currentHours: 91.5, changedDays: ['2026-11-03', '2026-11-05'] }], names)
    expect(it1.subText).toBe('Approved payroll changed after approval: 0926 (86.5h → 91.5h) · days changed: Nov 3, Nov 5')
    const [one] = driftItems([{ ...base, ledgerChanged: true, changedDays: ['2026-11-03'] }], names)
    expect(one.subText).toBe('Approved payroll changed after approval: 0926 (total still 86.5h) · days changed: Nov 3')
    expect(one.href).toBe(`${SA_PAYROLL_ADMIN_PATH}/dmc-1`)
  })
  it('ledger only: the text and the DMC href are exactly as before', () => {
    const [it1] = driftItems([{ ...base, ledgerChanged: true, changedDays: [], currentHours: 91.5 }], names)
    expect(it1).toMatchObject({ subText: 'Approved payroll changed after approval: 0926 (86.5h → 91.5h)', href: `${SA_PAYROLL_ADMIN_PATH}/dmc-1` })
  })
  it('caps the dates at 3 and says "+N more"', () => {
    const days = ['2026-11-02', '2026-11-03', '2026-11-04', '2026-11-05', '2026-11-06']
    const [d] = driftItems([{ ...base, changedDays: days }], names)
    expect(d.subText).toBe('Approved payroll: days changed after approval: 0926 — Nov 2, Nov 3, Nov 4 +2 more')
    const [l] = driftItems([{ ...base, ledgerChanged: true, changedDays: days }], names)
    expect(l.subText).toMatch(/ · days changed: Nov 2, Nov 3, Nov 4 \+2 more$/)
  })
  it('collapse folds only the ledger-changed DMCs; day-only items stay listed', () => {
    const items = driftItems([...drifted(12), base], names, { collapse: true })
    expect(items.map((i) => i.id)).toEqual(['drift:systemic', 'drift:dmc-1'])
    expect(items[0].subText).toBe('12 approved DMCs changed after approval — likely a settings change or a data correction')
  })
})
