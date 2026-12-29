import { describe, it, expect, vi } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import { createLoadErrorTracker } from '../load-error'
import {
  fetchNonComplianceActions,
  fetchNonComplianceEarliest,
  fetchNonComplianceView,
  mapNcRow,
  toExportRow,
  type NcRawRow,
} from '../noncompliance-view'

// The module-level caches are shared across the whole file, so every case keys itself into its own entry
// (a fresh period / viewer) rather than relying on test order.
let n = 0
function args(overrides: Record<string, unknown> = {}) {
  n += 1
  return {
    viewerId: 'viewer-a',
    detachmentIds: ['det-2', 'det-1'],
    periodStart: `2026-01-${String(n).padStart(2, '0')}`,
    periodEnd: '2026-02-01',
    clientKind: 'mcdonalds' as const,
    guardId: null,
    search: '',
    pages: { attendance: { kind: null, offset: 0, limit: 10 } },
    ...overrides,
  }
}

const VIEW = {
  totals: { attendance: 1, uir: 0, inspection: 0 },
  kind_counts: { attendance: {}, uir: {}, inspection: {} },
  leaders: { attendance: {}, uir: {}, inspection: {} },
  duty_warnings: [],
  pages: { attendance: { total: 1, rows: [] } },
}

function rpcClient(...results: Array<{ data?: unknown; error?: unknown }>) {
  const rpc = vi.fn()
  for (const r of results) rpc.mockResolvedValueOnce({ data: r.data ?? null, error: r.error ?? null })
  rpc.mockResolvedValue({ data: results.at(-1)?.data ?? null, error: results.at(-1)?.error ?? null })
  return { client: { rpc } as unknown as SupabaseClient, rpc }
}

describe('fetchNonComplianceView', () => {
  it('calls non_compliance_view with every argument and caches the success (miss then hit)', async () => {
    const a = args({ guardId: 'g-1', search: '  Cruz ' })
    const { client, rpc } = rpcClient({ data: VIEW })

    const first = await fetchNonComplianceView(client, a)
    expect(first.error).toBeNull()
    expect(first.cached).toBe(false)
    expect(first.view.totals.attendance).toBe(1)
    expect(rpc).toHaveBeenCalledWith('non_compliance_view', {
      p_detachment_ids: ['det-2', 'det-1'],
      p_period_start: a.periodStart,
      p_period_end: '2026-02-01',
      p_client_kind: 'mcdonalds',
      p_guard_id: 'g-1',
      p_search: 'Cruz',
      p_pages: { attendance: { kind: null, offset: 0, limit: 10 } },
    })

    const second = await fetchNonComplianceView(client, a)
    expect(second.cached).toBe(true)
    expect(rpc).toHaveBeenCalledTimes(1)
  })

  it('does NOT cache a failed load — the next call retries', async () => {
    const a = args()
    const err = { code: '57014', message: 'canceling statement due to statement timeout' }
    const { client, rpc } = rpcClient({ error: err }, { data: VIEW })

    const first = await fetchNonComplianceView(client, a)
    expect(first.error).toBe(err)
    expect(first.cached).toBe(false)
    expect(first.view.totals).toEqual({ attendance: 0, uir: 0, inspection: 0 })

    const second = await fetchNonComplianceView(client, a)
    expect(second.error).toBeNull()
    expect(second.cached).toBe(false)
    expect(rpc).toHaveBeenCalledTimes(2)
    expect((await fetchNonComplianceView(client, a)).cached).toBe(true)
  })

  it('treats a NULL payload with no error as a failure and never caches it', async () => {
    const a = args()
    const { client, rpc } = rpcClient({ data: null })
    const res = await fetchNonComplianceView(client, a)
    expect(res.error).toBeTruthy()
    expect(res.view.pages).toEqual({})
    await fetchNonComplianceView(client, a)
    expect(rpc).toHaveBeenCalledTimes(2)
  })

  it('never lets two viewers with the same scope share an entry', async () => {
    const base = args()
    const { client, rpc } = rpcClient({ data: VIEW })
    await fetchNonComplianceView(client, { ...base, viewerId: 'viewer-a' })
    const b = await fetchNonComplianceView(client, { ...base, viewerId: 'viewer-b' })
    expect(b.cached).toBe(false)
    expect(rpc).toHaveBeenCalledTimes(2)
    // and A is still warm under its own key
    expect((await fetchNonComplianceView(client, { ...base, viewerId: 'viewer-a' })).cached).toBe(true)
  })

  it('keys by scope regardless of id order, but by every other argument', async () => {
    const base = args()
    const { client, rpc } = rpcClient({ data: VIEW })
    await fetchNonComplianceView(client, base)
    expect((await fetchNonComplianceView(client, { ...base, detachmentIds: ['det-1', 'det-2'] })).cached).toBe(true)
    expect((await fetchNonComplianceView(client, { ...base, search: 'x' })).cached).toBe(false)
    expect((await fetchNonComplianceView(client, { ...base, guardId: 'g-9' })).cached).toBe(false)
    expect((await fetchNonComplianceView(client, { ...base, pages: { attendance: { kind: 'late_start', offset: 0, limit: 10 } } })).cached).toBe(false)
    expect((await fetchNonComplianceView(client, { ...base, clientKind: 'planet-sports' as const })).cached).toBe(false)
    expect(rpc).toHaveBeenCalledTimes(5)
  })

  it('cache:false (export batches) neither reads nor writes the cache', async () => {
    const a = args()
    const { client, rpc } = rpcClient({ data: VIEW })
    await fetchNonComplianceView(client, a, { cache: false })
    expect((await fetchNonComplianceView(client, a, { cache: false })).cached).toBe(false)
    expect(rpc).toHaveBeenCalledTimes(2)
    expect((await fetchNonComplianceView(client, a)).cached).toBe(false) // nothing was written
  })
})

describe('fetchNonComplianceEarliest', () => {
  it('returns the date, caches it per viewer in its own map, and a failure is null + tracked + not cached', async () => {
    n += 1
    const ids = [`e-${n}`]
    const { client, rpc } = rpcClient({ data: '2024-05-02' })
    const a = { viewerId: 'viewer-a', detachmentIds: ids, clientKind: 'mcdonalds' as const }
    expect(await fetchNonComplianceEarliest(client, a)).toBe('2024-05-02')
    expect(await fetchNonComplianceEarliest(client, a)).toBe('2024-05-02')
    expect(rpc).toHaveBeenCalledTimes(1)
    expect(rpc).toHaveBeenCalledWith('non_compliance_earliest', { p_detachment_ids: ids, p_client_kind: 'mcdonalds' })
    await fetchNonComplianceEarliest(client, { ...a, viewerId: 'viewer-b' })
    expect(rpc).toHaveBeenCalledTimes(2)

    const failing = { rpc: vi.fn().mockResolvedValue({ data: null, error: { message: 'boom' } }) } as unknown as SupabaseClient
    const track = createLoadErrorTracker('test')
    const b = { viewerId: 'viewer-a', detachmentIds: [`f-${n}`], clientKind: 'mcdonalds' as const, track }
    expect(await fetchNonComplianceEarliest(failing, b)).toBeNull()
    expect(track.failure()).toMatchObject({ fatal: false, sources: ['earliest date'] })
    await fetchNonComplianceEarliest(failing, b)
    expect((failing as unknown as { rpc: ReturnType<typeof vi.fn> }).rpc).toHaveBeenCalledTimes(2)
  })
})

describe('fetchNonComplianceActions', () => {
  const rec = (id: string, type = 'reason') => ({
    id, action_type: type, reason: 'late bus', submitted_by_name: 'Admin One', submitted_at: '2026-02-01T00:00:00+00:00',
  })

  it('maps the rows to DeviationActionRecord and is never cached (write-then-read sees the new action)', async () => {
    const { client, rpc } = rpcClient(
      { data: { 'late_start:g1:2026-02-01': [rec('a1')] } },
      { data: { 'late_start:g1:2026-02-01': [rec('a2', 'approved'), rec('a1')] } },
    )
    const call = () => fetchNonComplianceActions(client, { keys: ['late_start:g1:2026-02-01'], detachmentIds: ['det-1'] })
    const first = await call()
    expect(first.error).toBeNull()
    expect(first.byKey.get('late_start:g1:2026-02-01')).toEqual([
      { id: 'a1', actionType: 'reason', reason: 'late bus', submittedByName: 'Admin One', submittedAt: '2026-02-01T00:00:00+00:00' },
    ])
    const second = await call()
    expect(second.byKey.get('late_start:g1:2026-02-01')?.map((x) => x.id)).toEqual(['a2', 'a1'])
    expect(rpc).toHaveBeenCalledTimes(2)
  })

  it('chunks above 2,000 keys, de-duplicates, and merges the chunks', async () => {
    const keys = Array.from({ length: 4500 }, (_, i) => `k${i}`)
    const rpc = vi.fn(async (_fn: string, p: { p_keys: string[] }) => ({
      data: Object.fromEntries(p.p_keys.filter((k) => k === 'k0' || k === 'k4499').map((k) => [k, [rec(`id-${k}`)]])),
      error: null,
    }))
    const res = await fetchNonComplianceActions({ rpc } as unknown as SupabaseClient, { keys: [...keys, 'k0'], detachmentIds: ['d'] })
    expect(rpc).toHaveBeenCalledTimes(3)
    expect(rpc.mock.calls.map((c) => c[1].p_keys.length)).toEqual([2000, 2000, 500])
    expect(rpc.mock.calls.every((c) => c[0] === 'non_compliance_actions')).toBe(true)
    expect([...res.byKey.keys()].sort()).toEqual(['k0', 'k4499'])
    expect(res.error).toBeNull()
  })

  it('no keys = no call', async () => {
    const { client, rpc } = rpcClient({ data: {} })
    const res = await fetchNonComplianceActions(client, { keys: [], detachmentIds: ['d'] })
    expect(res.byKey.size).toBe(0)
    expect(rpc).not.toHaveBeenCalled()
  })

  it('an error is returned and tracked as the non-fatal "deviation notes" source', async () => {
    const err = { message: 'nope' }
    const { client } = rpcClient({ error: err })
    const track = createLoadErrorTracker('test')
    const res = await fetchNonComplianceActions(client, { keys: ['k'], detachmentIds: ['d'], track })
    expect(res.error).toBe(err)
    expect(res.byKey.size).toBe(0)
    expect(track.failure()).toMatchObject({ fatal: false, sources: ['deviation notes'] })
  })
})

function raw(over: Partial<NcRawRow>): NcRawRow {
  return {
    category: 'attendance', kind: 'late_start', row_key: 'late_start:g1:2026-03-02', row_uid: 'inc:late_start:s1',
    guard_id: 'g1', guard_name: 'Cruz, Juan', guard_code: 'G-001', detachment_id: 'd1', detachment_name: 'Store One',
    sa_id: 'sa1', sa_name: 'Reyes, Ana', row_date: '2026-03-02', row_at: '2026-03-01T23:30:00+00:00', shift: 'DS',
    duty_streak_days: null, off_streak_days: null, streak_start_evidence: null, uir_id: null, uir_count: null, inspection_id: null,
    ...over,
  }
}
const CTX = { clientKind: 'mcdonalds' as const, viewerCanOpenInspection: true }

describe('mapNcRow — reproduces the legacy loader rows', () => {
  it('unmanned: no guard, no time, no detail, no href', () => {
    const r = mapNcRow(raw({
      kind: 'unmanned', row_key: 'unmanned:u1', row_uid: 'unmanned:u1', guard_id: null, guard_name: null, guard_code: null,
      row_at: null, shift: 'NS',
    }), CTX)
    expect(r).toEqual({
      id: 'unmanned:u1', rowUid: 'unmanned:u1', kind: 'unmanned', guardId: null, guardName: null, guardCode: null,
      detachmentId: 'd1', detachmentName: 'Store One', saId: 'sa1', saName: 'Reyes, Ana',
      date: '2026-03-02', time: null, shift: 'NS', actions: undefined,
    })
    expect('detail' in r).toBe(false)
    expect('href' in r).toBe(false)
  })

  it('late_start / missing_end: View + consecutive-duty href, PHT time from row_at', () => {
    const r = mapNcRow(raw({}), CTX)
    expect(r).toMatchObject({
      id: 'late_start:g1:2026-03-02', kind: 'late_start', detail: 'View', time: '07:30', shift: 'DS', date: '2026-03-02',
      href: '/dashboard/employees/g1/consecutive-duty?around=2026-03-02', guardName: 'Cruz, Juan', guardCode: 'G-001',
    })
    const m = mapNcRow(raw({ kind: 'missing_end', row_key: 'missing_end:g1:2026-03-02', row_at: null }), CTX)
    expect(m).toMatchObject({ kind: 'missing_end', time: null, detail: 'View' })
  })

  it('seven_day: detail via sevenDayDetail (with the evidence caveat); two_off: day-off count', () => {
    const seven = mapNcRow(raw({
      kind: 'seven_day', row_key: 'seven_day:g1:2026-03-02', row_at: null, duty_streak_days: 9, streak_start_evidence: 'unfiled_off',
    }), CTX)
    expect(seven).toMatchObject({
      kind: 'seven_day', detail: '9 consecutive days · no duty Feb 21 (day off, not filed)', time: null,
      href: '/dashboard/employees/g1/consecutive-duty?around=2026-03-02',
    })
    const plain = mapNcRow(raw({ kind: 'seven_day', duty_streak_days: 7, streak_start_evidence: 'rested', row_at: null }), CTX)
    expect(plain.detail).toBe('7 consecutive days')
    const off = mapNcRow(raw({ kind: 'two_off', row_key: 'two_off:g1:2026-03-02', off_streak_days: 3, row_at: null }), CTX)
    expect(off).toMatchObject({ kind: 'two_off', detail: '3 consecutive day-offs', time: null })
  })

  it('uir: lacking shows the filed count, others View; href is the UIR page or the duty page when there is no UIR id', () => {
    const lacking = mapNcRow(raw({
      category: 'uir', kind: 'lacking', row_key: 'uir-lacking:g1:d1:2026-03-02', uir_id: null, uir_count: 1, row_at: null,
    }), CTX)
    expect(lacking).toMatchObject({
      kind: 'lacking', detail: '1 of 2 filed', href: '/dashboard/employees/g1/consecutive-duty?around=2026-03-02',
    })
    expect(mapNcRow(raw({ category: 'uir', kind: 'lacking', uir_count: null, row_at: null }), CTX).detail).toBe('0 of 2 filed')
    const rev = mapNcRow(raw({ category: 'uir', kind: 'for_revision', uir_id: 'uir-9', row_key: 'uir-for_revision:uir-9:2026-03-02' }), CTX)
    expect(rev).toMatchObject({ kind: 'for_revision', detail: 'View', href: '/dashboard/reports/securityassistant/uir/uir-9', time: '07:30' })
  })

  it('inspection: PHT time, no shift/detail, href ONLY when the viewer may open inspections', () => {
    const base = raw({
      category: 'inspection', kind: 'haircut', row_key: 'insp-haircut:i1', row_uid: 'insp:haircut:i1', inspection_id: 'i1',
      shift: null, guard_name: 'Sg. Cruz, Juan', guard_code: null, guard_id: null,
    })
    const open = mapNcRow(base, CTX)
    expect(open).toMatchObject({
      id: 'insp-haircut:i1', kind: 'haircut', shift: null, time: '07:30', guardId: null, guardName: 'Sg. Cruz, Juan', guardCode: null,
      href: '/dashboard/reports/securityassistant/mcdonalds/inspection/i1',
    })
    expect('detail' in open).toBe(false)
    expect(mapNcRow(base, { ...CTX, clientKind: 'planet-sports' }).href).toBe('/dashboard/reports/securityassistant/planet-sports/inspection/i1')
    const closed = mapNcRow(base, { ...CTX, viewerCanOpenInspection: false })
    expect(closed.href).toBeUndefined()
    expect('href' in closed && closed.href !== undefined).toBe(false)
  })

  it('row fields pass through: null sa name, empty guard name kept as ""', () => {
    expect(mapNcRow(raw({ sa_id: null, sa_name: null, guard_name: '' }), CTX)).toMatchObject({ saId: null, saName: null, guardName: '' })
  })

  it('toExportRow is the slim projection (no actions, no href)', () => {
    expect(toExportRow(raw({}), CTX)).toEqual({
      date: '2026-03-02', time: '07:30', shift: 'DS', kind: 'late_start', guardName: 'Cruz, Juan', guardCode: 'G-001',
      detachmentName: 'Store One', saName: 'Reyes, Ana', detail: 'View', badgeLabel: null,
    })
  })

  it('uir lacking carries the reason as badgeLabel through the row and the export projection (0 and 1)', () => {
    const zero = raw({ category: 'uir', kind: 'lacking', uir_count: 0, row_at: null })
    const one = raw({ category: 'uir', kind: 'lacking', uir_count: 1, row_at: null })
    expect(mapNcRow(zero, CTX)).toMatchObject({ badgeLabel: 'No UIR', detail: '0 of 2 filed' })
    expect(mapNcRow(one, CTX)).toMatchObject({ badgeLabel: '1 of 2 UIRs', detail: '1 of 2 filed' })
    expect(toExportRow(zero, CTX).badgeLabel).toBe('No UIR')
    expect(toExportRow(one, CTX).badgeLabel).toBe('1 of 2 UIRs')
    // Other UIR kinds keep the kind label (no badgeLabel).
    expect(mapNcRow(raw({ category: 'uir', kind: 'rejected', uir_id: 'u1' }), CTX)).not.toHaveProperty('badgeLabel')
  })
})
