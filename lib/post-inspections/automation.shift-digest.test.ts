import { describe, it, expect, vi, beforeEach } from 'vitest'
import { fakeAppSettings } from '@/lib/notifications/__tests__/fake-app-settings'

// #2246(a): the end-of-shift digest keeps ONE cursor entry per leg (admin / supervisor), so a retry delivers only the leg that failed
// and, after an accepted email, only its in-app copy. Real digest builder + real cursor JSON; the notifiers and reads are stubbed.
const h = vi.hoisted(() => ({
  notifyAdmins: vi.fn(), notifySupervisors: vi.fn(), rpc: vi.fn(),
  // read-failure injection (#2289): which of the three digest reads fails, and for how many calls
  fail: { read: null as null | 'compliance' | 'sub_findings' | 'missed_findings', times: 0 },
  found: { sub: 0, missed: 0 },
}))
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: vi.fn(), hasAdminClient: () => true }))
vi.mock('@/lib/notifications/admin-notify', () => ({ notifyAdmins: h.notifyAdmins }))
vi.mock('@/lib/notifications/supervisor-notify', () => ({ notifySupervisors: h.notifySupervisors }))
// The shift is always over; the compliance geometry is not under test here.
vi.mock('./coverage', () => ({ shiftEndMinuteFor: () => 0, normToShiftTimeline: (m: number) => m, assignmentCoverage: () => [] }))

import { runShiftDigestForDetachment, runPostInspectionsAutomation } from './automation'

const DET = { id: 'd1', name: 'Alpha', target_pct: 90 }
const REF = { windows: [], assignments: [{ shift: 'DS' }], posts: [], membership: [], readOk: true } as never
// 2026-11-17 18:00 PHT: DS effDate 2026-11-17
const T1 = Date.parse('2026-11-17T10:00:00Z')
const BELOW = [{ assignment_id: 'a', supervisory_post_id: 'p', area_code: 'A1', area_name: 'Gate', shift: 'DS', day: '2026-11-17', filed: 0, required: 4, supervisor_employee_id: null, supervisor_name: null, dar_filed: false }]
const failNow = (read: 'compliance' | 'sub_findings' | 'missed_findings') => {
  if (h.fail.read !== read || h.fail.times <= 0) return false
  h.fail.times--
  return true
}
// The missed_round count is the one that filters on kind; the other is the submission-linked count.
const chain = () => {
  let missed = false
  const q: Record<string, unknown> = {
    then: (res: (v: unknown) => unknown) =>
      res(failNow(missed ? 'missed_findings' : 'sub_findings') ? { count: null, data: null, error: { code: 'XX000' } } : { count: missed ? h.found.missed : h.found.sub, data: [], error: null }),
  }
  q.select = () => q
  q.eq = (c: string) => { if (c === 'kind') missed = true; return q }
  return q
}
const sb = {
  rpc: async (...a: unknown[]) => (failNow('compliance') ? { data: null, error: { code: 'XX000' } } : h.rpc(...a)),
  from: () => chain(),
}

const adminOk = { inAppExpected: true, inAppRowId: 'r1', emailSent: true }
const supOk = { emailSent: true, inAppExpected: true, inAppWritten: true }
const supInAppFail = { emailSent: true, inAppExpected: true, inAppWritten: false }
const run = (cursor: Record<string, string>, now = T1, ref = REF) => runShiftDigestForDetachment(sb, DET, now, ref, cursor)

beforeEach(() => {
  vi.clearAllMocks()
  vi.spyOn(console, 'error').mockImplementation(() => {})
  h.fail.read = null; h.fail.times = 0
  h.found.sub = 0; h.found.missed = 0
  h.rpc.mockResolvedValue({ data: BELOW, error: null })
  h.notifyAdmins.mockResolvedValue(adminOk)
  h.notifySupervisors.mockResolvedValue(supOk)
})

describe('shift digest per-leg cursors', () => {
  it('both legs delivered: legs and the legacy key are written, with per-leg provider key bases', async () => {
    const out = await run({})
    expect(out.fired).toBe(1)
    expect(out.cursor).toMatchObject({ 'd1:DS:admin': '2026-11-17', 'd1:DS:supervisor': '2026-11-17', 'd1:DS': '2026-11-17' })
    expect(h.notifyAdmins.mock.calls[0][0].idempotencyBase).toBe('post_inspections.shift_digest:d1:DS:2026-11-17:admin')
    expect(h.notifySupervisors.mock.calls[0][0].idempotencyBase).toBe('post_inspections.shift_digest:d1:DS:2026-11-17:supervisor')
    expect(h.notifyAdmins.mock.calls[0][0].restrictChannels).toBeUndefined()
  })

  // Catches: a below-target or equipment finding held back from the inbox although the morning summary lists missed rounds only.
  it.each([
    ['missed rounds only', [], 0, 2, 'daily-summary'], ['an area below target', BELOW, 0, 2, undefined], ['a finding from a filed form', [], 1, 1, undefined],
  ])('supervisor leg with %s: inboxVia %s', async (_name, cells, sub, missed, inboxVia) => {
    h.rpc.mockResolvedValue({ data: cells, error: null })
    h.found.sub = sub; h.found.missed = missed
    await run({})
    expect(h.notifySupervisors.mock.calls[0][0].inboxVia).toBe(inboxVia)
  })

  it('supervisor in-app fails after an accepted email: only that leg is retried, in-app only, and the legacy key waits for both', async () => {
    h.notifySupervisors.mockResolvedValueOnce(supInAppFail)
    const first = await run({})
    expect(first.cursor['d1:DS:admin']).toBe('2026-11-17')
    expect(first.cursor['d1:DS:supervisor']).toBeUndefined()
    expect(first.cursor['d1:DS:supervisor:emailed']).toBe('2026-11-17')
    expect(first.cursor['d1:DS']).toBeUndefined()
    const second = await run(first.cursor)
    expect(h.notifyAdmins).toHaveBeenCalledTimes(1)
    expect(h.notifySupervisors).toHaveBeenCalledTimes(2)
    expect(h.notifySupervisors.mock.calls[1][0].restrictChannels).toEqual(['in_app'])
    expect(second.cursor).toMatchObject({ 'd1:DS:supervisor': '2026-11-17', 'd1:DS': '2026-11-17' })
    expect(second.cursor['d1:DS:supervisor:emailed']).toBeUndefined()
    // fully settled: a third pass sends nothing
    await run(second.cursor)
    expect(h.notifySupervisors).toHaveBeenCalledTimes(2)
  })

  it('admin in-app fails after an accepted email: only the admin leg is retried, in-app only', async () => {
    h.notifyAdmins.mockResolvedValueOnce({ inAppExpected: true, inAppRowId: null, emailSent: true })
    const first = await run({})
    const second = await run(first.cursor)
    expect(h.notifySupervisors).toHaveBeenCalledTimes(1)
    expect(h.notifyAdmins.mock.calls[1][0].restrictChannels).toEqual(['in_app'])
    expect(second.cursor['d1:DS']).toBe('2026-11-17')
  })

  it('a leg that THROWS leaves no email marker, so its retry sends in full', async () => {
    h.notifySupervisors.mockRejectedValueOnce(new Error('boom'))
    const first = await run({})
    expect(first.cursor['d1:DS:supervisor:emailed']).toBeUndefined()
    await run(first.cursor)
    expect(h.notifySupervisors.mock.calls[1][0].restrictChannels).toBeUndefined()
  })

  it('a supervisor kind skipped by dispatch (inAppExpected false) counts as delivered', async () => {
    h.notifySupervisors.mockResolvedValue({ emailSent: false, inAppExpected: false, inAppWritten: false })
    const out = await run({})
    expect(out.cursor['d1:DS']).toBe('2026-11-17')
  })

  it('the legacy shift key from an older deploy is honoured: no re-send', async () => {
    const out = await run({ 'd1:DS': '2026-11-17' })
    expect(h.notifyAdmins).not.toHaveBeenCalled()
    expect(h.notifySupervisors).not.toHaveBeenCalled()
    expect(out.fired).toBe(0)
  })

  it('nothing to report marks both legs and the legacy key', async () => {
    h.rpc.mockResolvedValue({ data: [] })
    const out = await run({})
    expect(out.fired).toBe(0)
    expect(out.cursor).toMatchObject({ 'd1:DS:admin': '2026-11-17', 'd1:DS:supervisor': '2026-11-17', 'd1:DS': '2026-11-17' })
  })

  it('gives up on a leg after 3 attempts per occurrence: marks it done and logs a constant message', async () => {
    h.notifyAdmins.mockResolvedValue({ inAppExpected: true, inAppRowId: null, emailSent: false })
    let c: Record<string, string> = {}
    for (let i = 0; i < 3; i++) c = (await run(c)).cursor
    expect(h.notifyAdmins).toHaveBeenCalledTimes(3)
    expect(c['d1:DS:admin']).toBeUndefined()
    c = (await run(c)).cursor
    expect(h.notifyAdmins).toHaveBeenCalledTimes(3)
    expect(c['d1:DS:admin']).toBe('2026-11-17')
    expect(console.error).toHaveBeenCalledWith('[automation] shift digest leg gave up', expect.objectContaining({ kind: 'admin', detachmentId: 'd1' }))
  })

  it('DS rolls over at midnight PHT: a digest done for the 17th is due again for the 18th', async () => {
    const done = (await run({}, Date.parse('2026-11-17T15:59:00Z'))).cursor
    h.notifyAdmins.mockClear()
    await run(done, Date.parse('2026-11-17T15:59:30Z'))
    expect(h.notifyAdmins).not.toHaveBeenCalled()
    await run(done, Date.parse('2026-11-17T16:00:00Z'))
    expect(h.notifyAdmins).toHaveBeenCalledTimes(1)
  })

  it('NS rolls over at noon PHT: still the previous night at 11:59, the new night at 12:00', async () => {
    h.rpc.mockResolvedValue({ data: BELOW.map((c) => ({ ...c, shift: 'NS' })) })
    const ref = { windows: [], assignments: [{ shift: 'NS' }], posts: [], membership: [], readOk: true } as never
    const a = await run({}, Date.parse('2026-11-17T03:59:00Z'), ref)
    expect(a.cursor['d1:NS']).toBe('2026-11-16')
    h.notifyAdmins.mockClear()
    const b = await run(a.cursor, Date.parse('2026-11-17T04:00:00Z'), ref)
    expect(h.notifyAdmins).toHaveBeenCalledTimes(1)
    expect(b.cursor['d1:NS']).toBe('2026-11-17')
  })
})

// #2289: a failed digest read used to count as "zero findings" and settle the occurrence silently. Now that shift is skipped untouched.
describe('shift digest trusts its reads', () => {
  const READS = ['compliance', 'sub_findings', 'missed_findings'] as const
  const PENDING = { 'd1:DS:admin': '2026-11-17', 'd1:DS:supervisor:emailed': '2026-11-17', 'd1:DS:supervisor:tries': '2026-11-17:1' }
  const BOTH = { windows: [], assignments: [{ shift: 'DS' }, { shift: 'NS' }], posts: [], membership: [], readOk: true } as never

  for (const read of READS) {
    it(`${read} read fails before any send: nothing sent, cursor identical, counted; the recovery run sends and settles`, async () => {
      h.fail.read = read; h.fail.times = 1
      const first = await run({})
      expect(first.cursor).toEqual({})
      expect(first.fired).toBe(0)
      expect(first.readFailures).toBe(1)
      expect(h.notifyAdmins).not.toHaveBeenCalled()
      expect(h.notifySupervisors).not.toHaveBeenCalled()
      expect(console.error).toHaveBeenCalledWith('[automation] shift digest read failed; retrying next run', { detachmentId: 'd1', shift: 'DS', read, code: 'XX000' })
      const second = await run(first.cursor)
      expect(second.readFailures).toBe(0)
      expect(second.fired).toBe(1)
      expect(second.cursor).toMatchObject({ 'd1:DS:admin': '2026-11-17', 'd1:DS:supervisor': '2026-11-17', 'd1:DS': '2026-11-17' })
    })

    it(`${read} read fails with an emailed pending leg: every leg/emailed/tries key survives byte-identical, then recovery settles in-app only`, async () => {
      h.fail.read = read; h.fail.times = 1
      const first = await run({ ...PENDING })
      expect(JSON.stringify(first.cursor)).toBe(JSON.stringify(PENDING))
      expect(first.readFailures).toBe(1)
      expect(h.notifySupervisors).not.toHaveBeenCalled()
      const second = await run(first.cursor)
      expect(h.notifyAdmins).not.toHaveBeenCalled()
      expect(h.notifySupervisors.mock.calls[0][0].restrictChannels).toEqual(['in_app'])
      expect(second.cursor).toEqual({ 'd1:DS:admin': '2026-11-17', 'd1:DS:supervisor': '2026-11-17', 'd1:DS': '2026-11-17' })
    })

    it(`${read} read fails for one shift only: the sibling shift still digests`, async () => {
      h.rpc.mockResolvedValue({ data: [...BELOW, ...BELOW.map((c) => ({ ...c, shift: 'NS' }))], error: null })
      h.fail.read = read; h.fail.times = 1 // the DS reads run first
      const out = await run({}, T1, BOTH)
      expect(out.readFailures).toBe(1)
      expect(out.fired).toBe(1)
      expect(out.cursor['d1:DS']).toBeUndefined()
      expect(out.cursor['d1:DS:admin']).toBeUndefined()
      expect(out.cursor['d1:NS']).toBe('2026-11-17')
    })
  }

  it('an untrusted reference read (readOk false) skips the digest: no send, cursor unchanged, counted', async () => {
    const out = await run({ ...PENDING }, T1, { windows: [], assignments: [{ shift: 'DS' }], posts: [], membership: [], readOk: false } as never)
    expect(out.cursor).toEqual(PENDING)
    expect(out.fired).toBe(0)
    expect(out.readFailures).toBe(1)
    expect(h.rpc).not.toHaveBeenCalled()
    expect(h.notifyAdmins).not.toHaveBeenCalled()
    expect(console.error).toHaveBeenCalledWith('[automation] shift digest skipped: reference read failed', { detachmentId: 'd1' })
  })
})

describe('runPostInspectionsAutomation: the shift cursor read/write are checked', () => {
  const q = (data: unknown, error: unknown = null) => { const x: Record<string, unknown> = { then: (res: (v: unknown) => unknown) => res({ data, error }) }; for (const m of ['select', 'eq', 'is', 'in']) x[m] = () => x; return x }
  let configsError: unknown = null
  const mk = (settings: ReturnType<typeof fakeAppSettings>) => ({
    rpc: sb.rpc,
    from: (t: string) => {
      if (t === 'app_settings') return settings.table
      if (t === 'inspection_configs') return configsError ? q(null, configsError) : q([{ target_pct: 90, detachments: { id: 'd1', name: 'Alpha' } }])
      if (t === 'inspection_assignments') return q([{ shift: 'DS' }])
      if (t === 'inspection_findings') return sb.from()
      return q([])
    },
  })
  beforeEach(() => { configsError = null })
  const KEY = 'post_inspections.shift_digest_cursor'

  it('a cursor READ error skips the digest pass (it would re-digest everything) and says so', async () => {
    const s = fakeAppSettings()
    s.failRead = true
    const out = await runPostInspectionsAutomation(mk(s), T1)
    expect(h.notifyAdmins).not.toHaveBeenCalled()
    expect(out).toMatchObject({ digest_skipped: 'cursor_read_failed' })
    expect(s.upserts).toHaveLength(0)
  })

  it('a cursor WRITE error is logged and counted in the run result', async () => {
    const s = fakeAppSettings()
    s.failUpsert = () => true
    const out = await runPostInspectionsAutomation(mk(s), T1)
    expect(out).toMatchObject({ digests_fired: 1, cursor_write_failures: 1 })
    expect(console.error).toHaveBeenCalledWith('[automation] cursor persist failed', expect.objectContaining({ detachmentId: 'd1' }))
  })

  it('a clean run is not degraded and carries no failure keys', async () => {
    const out = await runPostInspectionsAutomation(mk(fakeAppSettings()), T1)
    expect(out).not.toHaveProperty('degraded')
    expect(out).not.toHaveProperty('read_failures')
  })

  it('a digest read failure marks the run degraded with the count, and the cursor stays unwritten for that shift', async () => {
    const s = fakeAppSettings()
    h.fail.read = 'compliance'; h.fail.times = 1
    const out = await runPostInspectionsAutomation(mk(s), T1)
    expect(out).toMatchObject({ read_failures: 1, digests_fired: 0, degraded: true, degraded_detail: 'read failures: 1' })
    expect(JSON.parse(s.get(KEY) ?? '{}')).toEqual({})
    expect(h.notifyAdmins).not.toHaveBeenCalled()
  })

  it('a cursor write failure marks the run degraded', async () => {
    const s = fakeAppSettings()
    s.failUpsert = () => true
    const out = await runPostInspectionsAutomation(mk(s), T1)
    expect(out).toMatchObject({ degraded: true, degraded_detail: 'cursor writes failed: 1' })
  })

  it('a cursor READ failure marks the run degraded', async () => {
    const s = fakeAppSettings()
    s.failRead = true
    const out = await runPostInspectionsAutomation(mk(s), T1)
    expect(out).toMatchObject({ digest_skipped: 'cursor_read_failed', degraded: true, degraded_detail: 'digest cursor read failed' })
  })

  it('the detail lists every cause, from counts only', async () => {
    const s = fakeAppSettings()
    s.failUpsert = () => true
    h.fail.read = 'sub_findings'; h.fail.times = 2
    const out = await runPostInspectionsAutomation(mk(s), T1)
    expect(out.degraded_detail).toBe('read failures: 1; cursor writes failed: 1')
  })

  it('a failed enabled-detachments read fails the run (throws) instead of reporting an ok run with 0 detachments', async () => {
    configsError = { code: 'XX000', message: 'secret detail' }
    await expect(runPostInspectionsAutomation(mk(fakeAppSettings()), T1)).rejects.toThrow('post-inspections automation: enabled detachments read failed')
    expect(console.error).toHaveBeenCalledWith('[automation] enabled detachments read failed', { code: 'XX000' })
  })

  it('persists the per-leg cursor JSON on success', async () => {
    const s = fakeAppSettings()
    await runPostInspectionsAutomation(mk(s), T1)
    expect(JSON.parse(s.get(KEY) ?? '{}')).toMatchObject({ 'd1:DS:admin': '2026-11-17', 'd1:DS': '2026-11-17' })
  })
})
