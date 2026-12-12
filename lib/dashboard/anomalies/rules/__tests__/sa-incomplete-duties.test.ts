import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

const scanApprovedDriftCached = vi.fn()
vi.mock('@/lib/sa-payroll/approved-drift', async (orig) => ({
  ...(await orig<typeof import('@/lib/sa-payroll/approved-drift')>()),
  scanApprovedDriftCached: (...a: unknown[]) => scanApprovedDriftCached(...a),   // drift internals are covered in approved-drift.test.ts
}))
let adminAvailable = true
const ADMIN = { __admin: true }
const createAdminClient = vi.fn(() => ADMIN)
vi.mock('@/lib/supabase/admin', () => ({ hasAdminClient: vi.fn(() => adminAvailable), createAdminClient: () => createAdminClient() }))
let accessNow: unknown = null
vi.mock('@/lib/admin-rbac/access', async (orig) => ({
  ...(await orig<typeof import('@/lib/admin-rbac/access')>()),
  getAdminAccess: vi.fn(async () => accessNow),
}))
// Passthrough with a hang switch for the timeout test (step 1 never answers) and a gate that holds step 2 (the open-duty scan) open
// so a test can look at the drift scan while the open-duty scan is still in flight.
const loader = vi.hoisted(() => ({ hang: false, hangWaiting: false, scanGate: null as Promise<void> | null, scanEntered: 0 }))
// the waiting-requests side-read: passthrough, with a switch that makes it never answer
vi.mock('@/lib/sa-payroll/corrections/pending', async (orig) => {
  const actual = await orig<typeof import('@/lib/sa-payroll/corrections/pending')>()
  return { ...actual, loadPendingRequests: (...a: Parameters<typeof actual.loadPendingRequests>) => (loader.hangWaiting ? new Promise<never>(() => {}) : actual.loadPendingRequests(...a)) }
})
vi.mock('@/lib/sa-payroll/open-duty-anomaly', async (orig) => {
  const actual = await orig<typeof import('@/lib/sa-payroll/open-duty-anomaly')>()
  return {
    ...actual,
    loadAnomalyInputs: (...a: Parameters<typeof actual.loadAnomalyInputs>) => (loader.hang ? new Promise<never>(() => {}) : actual.loadAnomalyInputs(...a)),
    scanAnomalyBacklog: async (...a: Parameters<typeof actual.scanAnomalyBacklog>) => {
      loader.scanEntered++
      if (loader.scanGate) await loader.scanGate
      return actual.scanAnomalyBacklog(...a)
    },
  }
})

import { saIncompleteDutiesRule, buildSaIncompleteDuties, withPendingNote, SA_INCOMPLETE_TIMEOUT_MS, SA_WAITING_READ_TIMEOUT_MS } from '../sa-incomplete-duties'
import { isAnomalyRuleVisible } from '../../visibility'
import { memorySupabase, type InjectedFailure } from '@/__tests__/lib/sa-payroll/helpers/memory-supabase'
import { TODAY, twinRows } from '@/__tests__/lib/sa-payroll/helpers/sa-windows'
import { SA_INCOMPLETE_DRILL_PATH, OPEN_DUTIES_PATH } from '@/lib/sa-payroll/anomaly-paths'
import { DRIFT_COLLAPSE_AT } from '@/lib/sa-payroll/approved-drift'
import type { AdminAccess } from '@/lib/admin-rbac/access'

vi.spyOn(console, 'error').mockImplementation(() => {})

const adminAccess = (over: Partial<AdminAccess> = {}): AdminAccess => ({
  isActive: true, userId: 'u', roles: ['admin'], isSuperAdmin: false, isDepartmentManager: false, isAdmin: true,
  classifications: ['manhour'], managerClassifications: [], restrictions: new Set<string>(), ...over,
})
const NOW = Date.parse('2026-08-20T04:00:00Z')
const so = (id: string, at: string, type: 'start' | 'end') => ({ id, sa_id: 'sa-1', submitted_at: at, type, status: 'on_duty', shift: 'DS', deleted_at: null })
const ANCHOR = [so('a0', '2025-01-02T00:00:00Z', 'start'), so('a1', '2025-01-02T12:00:00Z', 'end')]
const tables = (soundoffs: Record<string, unknown>[] = []) => ({
  detachment_supervisors: [{ position: 'Security Assistant', employees: { id: 'sa-1', full_name: 'Claro', user_id: null, employee_type: 'sa', status: 'on_duty' } }],
  payroll_periods: twinRows(14),
  v_sa_payroll_dmc_rows: [] as Record<string, unknown>[],
  sa_soundoffs: [...ANCHOR, ...soundoffs],
})
const mk = (soundoffs: Record<string, unknown>[] = [], fail: InjectedFailure[] = []) => memorySupabase(tables(soundoffs), { fail })
const compute = (soundoffs: Record<string, unknown>[] = [], over: { nowMs?: number; fail?: InjectedFailure[] } = {}) =>
  saIncompleteDutiesRule.compute({ supabase: mk(soundoffs, over.fail).client, today: TODAY, nowMs: over.nowMs ?? NOW })
const detail = (soundoffs: Record<string, unknown>[], opts: Parameters<typeof buildSaIncompleteDuties>[1] = {}) =>
  buildSaIncompleteDuties({ supabase: mk(soundoffs).client, today: TODAY, nowMs: NOW }, opts)
const DRIFT_OK = { status: 'ok', drifted: [], legacyCount: 0, checked: 0, dayChecked: 0, dayLegacyCount: 0, dayUnverifiableCount: 0, dayUnverifiable: [] }
const scanWindowRead = (f: { filters: Array<[string, unknown[]]> }) => f.filters.some(([op]) => op === 'lt')
const MAY = [
  so('m1', '2026-05-05T02:00:00Z', 'end'), so('m2', '2026-05-06T02:00:00Z', 'end'),   // k=7  (0926 in the spec's naming)
  so('m3', '2026-05-20T02:00:00Z', 'end'),                                            // k=6  (1026)
]
const drifted = (n: number) => Array.from({ length: n }, (_, i) => ({
  dmcId: `dmc-${i}`, saId: 'sa-1', periodCode: '0926', periodStart: '2026-05-01', periodEnd: '2026-05-15', storedHours: 86.5, currentHours: 91.5,
  ledgerChanged: true, changedDays: [] as string[],
}))

beforeEach(() => {
  scanApprovedDriftCached.mockReset(); scanApprovedDriftCached.mockResolvedValue(DRIFT_OK)
  createAdminClient.mockClear(); adminAvailable = true; accessNow = adminAccess(); loader.hang = false; loader.hangWaiting = false; loader.scanGate = null; loader.scanEntered = 0
})
afterEach(() => { vi.useRealTimers() })

describe('saIncompleteDutiesRule — shape and access', () => {
  it('keeps its key, drills into its own list page, and is visible only to admins who can use the admin SA payroll surfaces', async () => {
    expect(saIncompleteDutiesRule.key).toBe('sa-incomplete-duties')
    const r = await compute()
    expect(r).toMatchObject({ key: 'sa-incomplete-duties', count: 0, severity: 'ok', items: [], drillHref: SA_INCOMPLETE_DRILL_PATH })
    expect(r.unavailable).toBeUndefined()
    expect(isAnomalyRuleVisible(saIncompleteDutiesRule, adminAccess({ restrictions: new Set(['manhour:reports-admin:all']) }))).toBe(false)
    expect(isAnomalyRuleVisible(saIncompleteDutiesRule, adminAccess())).toBe(true)
  })
  it('compute() ITSELF withholds everything from an admin restricted from reports-admin (or a non-admin): no queries, no service-role client, no drift scan', async () => {
    for (const a of [adminAccess({ restrictions: new Set(['manhour:reports-admin:all']) }), adminAccess({ isAdmin: false }), null]) {
      accessNow = a
      const m = mk(MAY)
      const r = await saIncompleteDutiesRule.compute({ supabase: m.client, today: TODAY, nowMs: NOW })
      expect(r).toMatchObject({ count: 0, items: [] })
      expect(m.calls).toEqual([])
      expect(createAdminClient).not.toHaveBeenCalled()
      expect(scanApprovedDriftCached).not.toHaveBeenCalled()
    }
  })
})

describe('saIncompleteDutiesRule — open duties', () => {
  it('a May open duty is caught: badge counts the 3 sound-offs, the SUBTITLE says it in words, and the list item is deduped per SA and linked to the tab', async () => {
    const r = await compute(MAY)
    expect(r.count).toBe(3)
    expect(r.severity).toBe('danger')
    expect(r.subtitle).toBe('1 SA with 3 open sound-offs')
    expect(r.subtitleTone ?? 'danger').toBe('danger')
    expect(r.items).toEqual([{ id: 'sa-1', name: 'Claro', subText: '3 open sound-offs: c7 ×2, c6 ×1', href: `${OPEN_DUTIES_PATH}?sa=sa-1`, severity: 'danger' }])
  })
  it('an open duty older than the 12-period lookback is NOT reported', async () => {
    expect((await compute([so('old', '2026-02-05T02:00:00Z', 'end')])).items).toEqual([])   // k=13
  })
  it('on duty now: a Start 3h old is ignored; 25h later (ctx.nowMs) it is an open duty', async () => {
    const start = so('on', '2026-08-20T01:00:00Z', 'start')
    expect((await compute([start])).items).toEqual([])
    expect((await compute([start], { nowMs: Date.parse('2026-08-21T02:00:00Z') })).items).toHaveLength(1)
  })
  it('a stray second Start and an orphan End are still flagged while the first Start is on duty (ported case)', async () => {
    const r = await compute([so('on1', '2026-08-20T01:00:00Z', 'start'), so('on2', '2026-08-20T01:30:00Z', 'start'), so('orph', '2026-08-18T02:00:00Z', 'end')])
    expect(r.items[0].subText).toMatch(/^2 open sound-offs/)
  })
  it('scan unavailable → unavailable (today\'s behaviour); the drift scan was already started concurrently, but its answer is not used', async () => {
    scanApprovedDriftCached.mockResolvedValue({ status: 'ok', drifted: drifted(3), legacyCount: 0, checked: 3, dayChecked: 0, dayLegacyCount: 0, dayUnverifiableCount: 0, dayUnverifiable: [] })
    const r = await compute(MAY, { fail: [{ table: 'sa_soundoffs', when: scanWindowRead }] })
    expect(r).toMatchObject({ unavailable: true, count: 0, items: [] })
  })
  // Re-pointed from PR #1457's sa-incomplete-duties.compute.test.ts (merged into this file): the "never a false clear"
  // guarantees now run through the REAL loaders (loadComplianceInputs → strict readers; scanOpenDuties) via memorySupabase `fail`.
  it('period read failure → unavailable, not an all-clear (#1457: period read failure)', async () => {
    const r = await compute(MAY, { fail: [{ table: 'payroll_periods' }] })
    expect(r).toMatchObject({ unavailable: true, count: 0, severity: 'ok', items: [] })
    expect(scanApprovedDriftCached).not.toHaveBeenCalled()
  })
  it('roster read failure → unavailable, not an all-clear (#1457: roster read failure)', async () => {
    const r = await compute(MAY, { fail: [{ table: 'detachment_supervisors' }] })
    expect(r).toMatchObject({ unavailable: true, count: 0, severity: 'ok', items: [] })
    expect(scanApprovedDriftCached).not.toHaveBeenCalled()
  })
  it('a successful period read with no periods at all → plain clear, not unavailable (#1457: no current period)', async () => {
    const r = await saIncompleteDutiesRule.compute({ supabase: memorySupabase({ ...tables(), payroll_periods: [] }).client, today: TODAY, nowMs: NOW })
    expect(r).toMatchObject({ count: 0, severity: 'ok', items: [] })
    expect(r.unavailable).toBeUndefined()
  })
  it('successful reads and nothing open → clear, not unavailable (#1457: no open duties)', async () => {
    const r = await compute()
    expect(r).toMatchObject({ count: 0, severity: 'ok', items: [] })
    expect(r.unavailable).toBeUndefined()
  })
  it('a sound-off read error (any sa_soundoffs read) → unavailable, not a clear (#1457: sa_soundoffs read error)', async () => {
    const r = await compute(MAY, { fail: [{ table: 'sa_soundoffs' }] })
    expect(r).toMatchObject({ unavailable: true, count: 0, severity: 'ok', items: [] })
  })
  // #1457 also pinned two PAGING cases here (an open Start past row 1,000 is still found; a later page that errors →
  // unavailable). Paging now lives entirely inside scanOpenDuties' strict reader and is pinned there:
  // __tests__/lib/sa-payroll/open-duty-scan-reader.test.ts ("pages past the 1000-row ceiling and LOSES NO ROW", and the
  // later-page / later-chunk failure cases). The rule no longer reads sa_soundoffs itself.
  it('no roster is a genuine all-clear (reads succeeded)', async () => {
    const r = await saIncompleteDutiesRule.compute({ supabase: memorySupabase({ ...tables(), detachment_supervisors: [] }).client, today: TODAY, nowMs: NOW })
    expect(r).toMatchObject({ count: 0, severity: 'ok' })
    expect(r.unavailable).toBeUndefined()
    expect(scanApprovedDriftCached).not.toHaveBeenCalled()   // empty inputs: no service-role drift read
    expect(createAdminClient).not.toHaveBeenCalled()
  })
})

describe('saIncompleteDutiesRule — post-approval drift', () => {
  it('drift detected: counts and subtitle include it; the list gets a second group after the duty items', async () => {
    scanApprovedDriftCached.mockResolvedValue({ status: 'ok', drifted: drifted(1), legacyCount: 0, checked: 1, dayChecked: 0, dayLegacyCount: 0, dayUnverifiableCount: 0, dayUnverifiable: [] })
    const r = await compute(MAY)
    expect(r.count).toBe(4)                                   // 3 open sound-offs + 1 drifted DMC
    expect(r.subtitle).toBe('1 SA with 3 open sound-offs; 1 approved payroll changed after approval')
    expect(r.items.map((i) => i.id)).toEqual(['sa-1', 'drift:dmc-0'])
    expect(r.items[1]).toMatchObject({ name: 'Claro', subText: 'Approved payroll changed after approval: 0926 (86.5h → 91.5h)', severity: 'danger' })
  })
  it('drift alone (no open duties) still raises the card', async () => {
    scanApprovedDriftCached.mockResolvedValue({ status: 'ok', drifted: drifted(2), legacyCount: 0, checked: 2, dayChecked: 0, dayLegacyCount: 0, dayUnverifiableCount: 0, dayUnverifiable: [] })
    const r = await compute()
    expect(r).toMatchObject({ count: 2, severity: 'danger', subtitle: '2 approved payrolls changed after approval' })
  })
  it('drift NOT detected: nothing added, no subtitle', async () => {
    const r = await compute(MAY)
    expect(r.count).toBe(3)
    expect(r.subtitle).toBe('1 SA with 3 open sound-offs')
  })
  it('drift gets the approved rows + canonical periods, the service-role client, the request instant, and no `fresh` on the card path', async () => {
    await compute(MAY)
    const [adminArg, a, nowMs, opts] = scanApprovedDriftCached.mock.calls[0]
    expect(adminArg).toBe(ADMIN)
    expect(a.periods.length).toBeGreaterThan(12)
    expect(Array.isArray(a.dmcRows)).toBe(true)
    expect(nowMs).toBe(NOW)
    expect(opts?.fresh).toBeFalsy()
  })
  it('no service-role key configured → drift is asked with null (unavailable only if something is approved)', async () => {
    adminAvailable = false
    await compute(MAY)
    expect(scanApprovedDriftCached.mock.calls[0][0]).toBeNull()
    expect(createAdminClient).not.toHaveBeenCalled()
  })
  it('drift UNAVAILABLE with real open duties: counts and subtitle still show, with a red note; the card is not marked unavailable', async () => {
    scanApprovedDriftCached.mockResolvedValue({ status: 'unavailable' })
    const r = await compute(MAY)
    expect(r.items).toHaveLength(1)
    expect(r.count).toBe(3)
    expect(r.unavailable).toBeUndefined()
    expect(r.subtitle).toBe('1 SA with 3 open sound-offs; approved-payroll change check unavailable right now')
    expect(r.subtitleTone ?? 'danger').toBe('danger')
  })
  it('drift UNAVAILABLE and nothing else to show → unavailable (never an all-clear)', async () => {
    scanApprovedDriftCached.mockResolvedValue({ status: 'unavailable' })
    expect(await compute()).toMatchObject({ unavailable: true, count: 0 })
  })
  it('approved DMCs that cannot be change-checked are mentioned in an info subtitle, never listed as drift', async () => {
    scanApprovedDriftCached.mockResolvedValue({ ...DRIFT_OK, legacyCount: 2 })
    const r = await compute()
    expect(r.count).toBe(0)
    expect(r.subtitle).toMatch(/2 approved payrolls were approved before change-checking/)
    expect(r.subtitleTone).toBe('info')
  })
  it('an exception anywhere is unavailable, not a thrown error', async () => {
    const logged = vi.mocked(console.error); logged.mockClear()
    const boom = new Error('boom')
    scanApprovedDriftCached.mockRejectedValue(boom)
    expect((await compute(MAY)).unavailable).toBe(true)   // drift threw (a bug, not a read failure): the state is unknown
    // never a silent grey card: a constant message, the Error itself in the object (lint:log-args shape)
    expect(logged).toHaveBeenCalledWith('[sa-incomplete-duties] rule failed or timed out', { error: boom })
  })
  it('each call returns its OWN result object: a caller mutating one cannot poison a later render', async () => {
    scanApprovedDriftCached.mockRejectedValue(new Error('boom'))
    const first = await detail(MAY, {})
    first.result.items.push({ id: 'x' } as never); first.result.count = 99; first.result.severity = 'danger'
    const second = await detail(MAY, {})
    expect(second.result).toMatchObject({ unavailable: true, count: 0, severity: 'ok', items: [] })
    expect(second.result).not.toBe(first.result)
  })
})

describe('saIncompleteDutiesRule — the drift scan overlaps the open-duty scan (cost fix f)', () => {
  const deferred = <T,>() => { let resolve!: (v: T) => void; const promise = new Promise<T>((r) => { resolve = r }); return { promise, resolve } }
  const flush = () => new Promise<void>((r) => setTimeout(r, 0))

  it('both scans are in flight at the same time: drift starts while the open-duty scan has not finished, and neither waits for the other', async () => {
    const gate = deferred<void>(); loader.scanGate = gate.promise
    const drift = deferred<unknown>(); scanApprovedDriftCached.mockReturnValue(drift.promise)
    let done = false
    const p = compute(MAY).then((r) => { done = true; return r })
    await flush()
    expect(loader.scanEntered).toBe(1)                               // the open-duty scan has started and is held open
    expect(scanApprovedDriftCached).toHaveBeenCalledTimes(1)         // ...and the drift scan is already running beside it
    expect(done).toBe(false)
    drift.resolve({ status: 'ok', drifted: drifted(1), legacyCount: 0, checked: 1, dayChecked: 0, dayLegacyCount: 0, dayUnverifiableCount: 0, dayUnverifiable: [] })   // drift finishes FIRST; the card still waits for the scan
    await flush()
    expect(done).toBe(false)
    gate.resolve()
    const r = await p
    expect(r.count).toBe(4)                                          // 3 open sound-offs + 1 drifted DMC: both answers are used
    expect(r.items.map((i) => i.id)).toEqual(['sa-1', 'drift:dmc-0'])
  })
  it('the open-duty scan can finish first: the card then waits for the drift answer', async () => {
    const drift = deferred<unknown>(); scanApprovedDriftCached.mockReturnValue(drift.promise)
    let done = false
    const p = compute(MAY).then((r) => { done = true; return r })
    await flush()
    expect(done).toBe(false)
    drift.resolve({ status: 'ok', drifted: [], legacyCount: 0, checked: 0, dayChecked: 0, dayLegacyCount: 0, dayUnverifiableCount: 0, dayUnverifiable: [] })
    expect((await p).count).toBe(3)
  })
  it('a drift scan that REJECTS while the open-duty scan is unavailable is not an unhandled rejection; the card is unavailable', async () => {
    const unhandled: unknown[] = []
    const onUnhandled = (e: unknown) => { unhandled.push(e) }
    process.on('unhandledRejection', onUnhandled)
    try {
      scanApprovedDriftCached.mockRejectedValue(new Error('drift boom'))
      const r = await compute(MAY, { fail: [{ table: 'sa_soundoffs', when: scanWindowRead }] })
      await flush(); await flush()
      expect(r).toMatchObject({ unavailable: true, count: 0, items: [] })
      expect(unhandled).toEqual([])
    } finally { process.off('unhandledRejection', onUnhandled) }
  })
  it('the access gate still comes first: a restricted admin starts neither scan', async () => {
    accessNow = adminAccess({ restrictions: new Set(['manhour:reports-admin:all']) })
    await compute(MAY)
    expect(loader.scanEntered).toBe(0)
    expect(scanApprovedDriftCached).not.toHaveBeenCalled()
    expect(createAdminClient).not.toHaveBeenCalled()
  })
})

describe('saIncompleteDutiesRule — systemic drift (a settings change moves every approved DMC)', () => {
  const many = DRIFT_COLLAPSE_AT + 2
  beforeEach(() => { scanApprovedDriftCached.mockResolvedValue({ status: 'ok', drifted: drifted(many), legacyCount: 0, checked: 40, dayChecked: 0, dayLegacyCount: 0, dayUnverifiableCount: 0, dayUnverifiable: [] }) })
  it('the card result collapses to ONE item, still counts all N, and says "likely a settings change"', async () => {
    const r = await compute(MAY)
    expect(r.count).toBe(3 + many)
    expect(r.items.map((i) => i.id)).toEqual(['sa-1', 'drift:systemic'])
    expect(r.subtitle).toBe(`1 SA with 3 open sound-offs; ${many} approved payrolls changed after approval — likely a settings change or a data correction`)
  })
  it('the drill-page variant expands to every DMC and reports the systemic count', async () => {
    const d = await detail(MAY, { expandDrift: true, fresh: true })
    expect(d.result.items.filter((i) => i.id.startsWith('drift:dmc-'))).toHaveLength(many)
    expect(d.systemicDriftCount).toBe(many)
    expect(scanApprovedDriftCached.mock.calls[0][3]).toMatchObject({ fresh: true })
  })
  it('a handful of drifted DMCs is NOT systemic: listed individually, systemicDriftCount null', async () => {
    scanApprovedDriftCached.mockResolvedValue({ status: 'ok', drifted: drifted(2), legacyCount: 0, checked: 40, dayChecked: 0, dayLegacyCount: 0, dayUnverifiableCount: 0, dayUnverifiable: [] })
    const d = await detail(MAY, {})
    expect(d.systemicDriftCount).toBeNull()
    expect(d.result.items.filter((i) => i.id.startsWith('drift:dmc-'))).toHaveLength(2)
  })
})

describe('saIncompleteDutiesRule — timeout', () => {
  it('a rule slower than SA_INCOMPLETE_TIMEOUT_MS becomes `unavailable` instead of stalling the Anomalies card', async () => {
    vi.mocked(console.error).mockClear()
    vi.useFakeTimers()
    loader.hang = true
    const p = compute(MAY)
    await vi.advanceTimersByTimeAsync(SA_INCOMPLETE_TIMEOUT_MS + 1)
    expect(await p).toMatchObject({ unavailable: true, count: 0, items: [] })
    expect(vi.mocked(console.error)).toHaveBeenCalledWith('[sa-incomplete-duties] rule failed or timed out', { error: expect.any(Error) })
  })
  it('the drill page can ask for a longer budget', async () => {
    vi.useFakeTimers()
    loader.hang = true
    let settled = false
    const p = buildSaIncompleteDuties({ supabase: mk(MAY).client, today: TODAY, nowMs: NOW }, { timeoutMs: SA_INCOMPLETE_TIMEOUT_MS * 3 }).then((d) => { settled = true; return d })
    await vi.advanceTimersByTimeAsync(SA_INCOMPLETE_TIMEOUT_MS + 1)
    expect(settled).toBe(false)
    await vi.advanceTimersByTimeAsync(SA_INCOMPLETE_TIMEOUT_MS * 2)
    expect((await p).result.unavailable).toBe(true)
  })
})

describe('withPendingNote', () => {
  it('leaves the text alone for 0, singular for 1, plural otherwise', () => {
    expect(withPendingNote('3 open sound-offs: c7 ×2', 0)).toBe('3 open sound-offs: c7 ×2')
    expect(withPendingNote('x', 1)).toBe('x · 1 fix request waiting for review')
    expect(withPendingNote('x', 2)).toBe('x · 2 fix requests waiting for review')
  })
})

describe('saIncompleteDutiesRule — waiting fix requests (Task 10)', () => {
  const waiting = (id: string, saId = 'sa-1') => ({ id, sa_id: saId, soundoff_id: `so-${id}`, kind: 'add_end', requested_at: '2026-08-19T00:00:00Z', status: 'requested', target_snapshot: null })
  const computeWith = (rows: Record<string, unknown>[], fail: InjectedFailure[] = [], soundoffs = MAY) => {
    const m = memorySupabase({ ...tables(soundoffs), sa_soundoff_corrections: rows }, { fail })
    return saIncompleteDutiesRule.compute({ supabase: m.client, today: TODAY, nowMs: NOW }).then((r) => ({ r, m }))
  }
  const correctionReads = (m: { calls: Array<{ table: string }> }) => m.calls.filter((c) => c.table === 'sa_soundoff_corrections')
  const BASE = '3 open sound-offs: c7 ×2, c6 ×1'

  it('2 waiting requests → the open-duty item ends with "· 2 fix requests waiting for review"', async () => {
    const { r } = await computeWith([waiting('r1'), waiting('r2')])
    expect(r.items[0].subText).toBe(`${BASE} · 2 fix requests waiting for review`)
  })
  it('1 waiting request → singular', async () => {
    const { r } = await computeWith([waiting('r1')])
    expect(r.items[0].subText).toBe(`${BASE} · 1 fix request waiting for review`)
  })
  it('0 waiting → subText unchanged; handled (non-requested) rows are not counted', async () => {
    const { r } = await computeWith([{ ...waiting('r1'), status: 'applied' }, { ...waiting('r2'), status: 'rejected' }])
    expect(r.items[0].subText).toBe(BASE)
  })
  it('a request for another SA does not annotate this SA; a request for an SA with no open duty creates no item', async () => {
    const { r } = await computeWith([waiting('r1', 'sa-other')])
    expect(r.items).toHaveLength(1)
    expect(r.items[0].subText).toBe(BASE)
    expect(r.count).toBe(3)
  })
  it('a FAILED corrections read leaves the item unannotated, is NOT unavailable, and logs the fixed line (the one deliberate exception to "unknown is never zero")', async () => {
    vi.mocked(console.error).mockClear()
    const { r } = await computeWith([waiting('r1')], [{ table: 'sa_soundoff_corrections' }])
    expect(r.unavailable).toBeUndefined()
    expect(r.count).toBe(3)
    expect(r.items[0].subText).toBe(BASE)
    expect(console.error).toHaveBeenCalledWith('[anomaly] sa-incomplete-duties: waiting-requests read failed')
  })
  it('a SLOW waiting-requests read gives up on its own short budget: the card is still answered (not unavailable), unannotated, long before the rule timeout', async () => {
    vi.useFakeTimers()
    vi.mocked(console.error).mockClear()
    loader.hangWaiting = true
    const p = saIncompleteDutiesRule.compute({ supabase: memorySupabase({ ...tables(MAY), sa_soundoff_corrections: [waiting('r1')] }).client, today: TODAY, nowMs: NOW })
    expect(SA_WAITING_READ_TIMEOUT_MS).toBeLessThan(SA_INCOMPLETE_TIMEOUT_MS)
    await vi.advanceTimersByTimeAsync(SA_WAITING_READ_TIMEOUT_MS + 1)
    const r = await p
    expect(r.unavailable).toBeUndefined()
    expect(r.count).toBe(3)
    expect(r.items[0].subText).toBe(BASE)
    expect(console.error).toHaveBeenCalledWith('[anomaly] sa-incomplete-duties: waiting-requests read failed')
  })
  it('issues exactly ONE corrections query per compute', async () => {
    const { m } = await computeWith([waiting('r1'), waiting('r2')])
    expect(correctionReads(m)).toHaveLength(1)
  })
  it('no open duties → no corrections query at all', async () => {
    const { r, m } = await computeWith([waiting('r1')], [], [])
    expect(r.items).toEqual([])
    expect(correctionReads(m)).toHaveLength(0)
  })
  it('drift items are left untouched even for an SA with waiting requests', async () => {
    scanApprovedDriftCached.mockResolvedValue({ status: 'ok', drifted: drifted(1), legacyCount: 0, checked: 1, dayChecked: 0, dayLegacyCount: 0, dayUnverifiableCount: 0, dayUnverifiable: [] })
    const { r } = await computeWith([waiting('r1')])
    expect(r.items.map((i) => i.id)).toEqual(['sa-1', 'drift:dmc-0'])
    expect(r.items[0].subText).toContain('fix request waiting')
    expect(r.items[1].subText).toBe('Approved payroll changed after approval: 0926 (86.5h → 91.5h)')
  })
})

describe('saIncompleteDutiesRule — day-level drift and unverifiable approvals', () => {
  const dayOnly = (n: number, from = 0) => Array.from({ length: n }, (_, i) => ({
    ...drifted(1)[0], dmcId: `day-${from + i}`, ledgerChanged: false, changedDays: ['2026-05-03'], storedHours: 86.5, currentHours: 86.5,
  }))
  const unv = (reason: 'approver_removed' | 'no_approver_ticks', i = 0) => ({ dmcId: `unv-${i}`, saId: 'sa-1', periodCode: '0926', reason })
  const scanOf = (over: Record<string, unknown>) => ({ ...DRIFT_OK, ...over })

  it('day-only: its own subtitle part, counted on the badge, never "likely a settings change"', async () => {
    scanApprovedDriftCached.mockResolvedValue(scanOf({ drifted: dayOnly(2), checked: 2 }))
    const r = await compute()
    expect(r).toMatchObject({ count: 2, severity: 'danger', subtitle: '2 approved payrolls with days changed after approval' })
    expect(r.partial).toBeUndefined()
    expect(r.items.map((i) => i.href)).toEqual(['/dashboard/reports/admin/sa-payroll/day-0/day/2026-05-03', '/dashboard/reports/admin/sa-payroll/day-1/day/2026-05-03'])
  })
  it('five day-only DMCs out of five checked are never reported as a settings change', async () => {
    scanApprovedDriftCached.mockResolvedValue(scanOf({ drifted: dayOnly(5), checked: 5 }))
    const d = await detail([], { expandDrift: true })
    expect(d.systemicDriftCount).toBeNull()
    expect(d.result.subtitle).toBe('5 approved payrolls with days changed after approval')
    expect(d.result.items.map((i) => i.id)).toEqual(['drift:day-0', 'drift:day-1', 'drift:day-2', 'drift:day-3', 'drift:day-4'])
  })
  it('mixed ledger + day-only: both parts, the ledger part first, the badge counts both', async () => {
    scanApprovedDriftCached.mockResolvedValue(scanOf({ drifted: [...drifted(1), ...dayOnly(1)], checked: 9 }))
    const r = await compute(MAY)
    expect(r.count).toBe(5)
    expect(r.subtitle).toBe('1 SA with 3 open sound-offs; 1 approved payroll changed after approval; 1 approved payroll with days changed after approval')
  })
  it('systemic ledger drift still says "likely a settings change" even with day-only DMCs alongside; the day-only ones stay listed', async () => {
    const many = DRIFT_COLLAPSE_AT + 1
    scanApprovedDriftCached.mockResolvedValue(scanOf({ drifted: [...drifted(many), ...dayOnly(2)], checked: 40 }))
    const r = await compute()
    expect(r.subtitle).toBe(`${many} approved payrolls changed after approval — likely a settings change or a data correction; 2 approved payrolls with days changed after approval`)
    expect(r.items.map((i) => i.id)).toEqual(['drift:systemic', 'drift:day-0', 'drift:day-1'])
    const d = await detail([], { expandDrift: true })
    expect(d.systemicDriftCount).toBe(many)
  })
  it('unverifiable only: NOT a clear — partial: true, no count, a neutral note (singular and plural)', async () => {
    scanApprovedDriftCached.mockResolvedValue(scanOf({ dayUnverifiableCount: 1, dayUnverifiable: [unv('approver_removed')] }))
    const one = await compute()
    expect(one).toMatchObject({ count: 0, severity: 'ok', partial: true, subtitle: "1 approved payroll couldn't be day-checked", subtitleTone: 'info' })
    expect(one.unavailable).toBeUndefined()
    scanApprovedDriftCached.mockResolvedValue(scanOf({ dayUnverifiableCount: 2, dayUnverifiable: [unv('approver_removed'), unv('no_approver_ticks', 1)] }))
    expect((await compute()).subtitle).toBe("2 approved payrolls couldn't be day-checked")
  })
  it('unverifiable + verified findings (open duties, day-only drift): partial: true, every finding kept, the note added, tone stays danger', async () => {
    scanApprovedDriftCached.mockResolvedValue(scanOf({ drifted: dayOnly(1), checked: 3, dayUnverifiableCount: 2, dayUnverifiable: [unv('approver_removed'), unv('no_approver_ticks', 1)] }))
    const r = await compute(MAY)
    expect(r).toMatchObject({ count: 4, severity: 'danger', partial: true })
    expect(r.subtitle).toBe("1 SA with 3 open sound-offs; 1 approved payroll with days changed after approval; 2 approved payrolls couldn't be day-checked")
    expect(r.subtitleTone ?? 'danger').toBe('danger')
    expect(r.items.map((i) => i.id)).toEqual(['sa-1', 'drift:day-0'])
  })
  it('no unverifiable approvals: partial is not set', async () => {
    expect((await compute(MAY)).partial).toBeUndefined()
  })
  it('the drill detail lists the unverifiable payrolls with the SA name, period and reason', async () => {
    scanApprovedDriftCached.mockResolvedValue(scanOf({ dayUnverifiableCount: 2, dayUnverifiable: [unv('approver_removed'), unv('no_approver_ticks', 1)] }))
    const d = await detail([], { expandDrift: true })
    expect(d.dayUnverifiable).toEqual([
      { dmcId: 'unv-0', name: 'Claro', periodCode: '0926', reason: 'approver_removed' },
      { dmcId: 'unv-1', name: 'Claro', periodCode: '0926', reason: 'no_approver_ticks' },
    ])
  })
})
