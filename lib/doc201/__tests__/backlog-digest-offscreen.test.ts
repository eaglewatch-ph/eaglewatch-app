import { beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: () => ({}) }))
vi.mock('@/lib/notifications/supervisor-notify', () => ({ notifySupervisors: vi.fn() }))
vi.mock('@/lib/notifications/admin-notify', () => ({ notifyAdmins: vi.fn() }))
vi.mock('@/lib/notifications/digest-cadence', () => ({ digestCadenceGate: vi.fn(async () => ({ send: true })) }))

import {
  claimOffScreenWeek, loadOffScreenLastWeek, markOffScreenDelivered, releaseOffScreenWeek, runBacklogDigestWithDeps, runOffScreenDigestWithDeps,
} from '../backlog-digest-sweep'
import { fakeClaimsDb } from './digest-claims-fake'
import { DOC201_DIGEST_CLAIM_STALE_SECONDS } from '../digest-claims'
import type { BacklogRow } from '../backlog-digest'
import type { OffScreenChange } from '../license-offscreen'

// Monday 16 Nov 2026 (the cron fires Monday 08:15 PHT): the last completed week is 9-15 Nov.
const today = '2026-11-16'
const change = (over: Partial<OffScreenChange> = {}): OffScreenChange => ({
  id: '1', employeeId: 'e1', guardName: 'Test Guard', guardCode: 'G-0001', changedAt: '2026-11-10T03:00:00Z',
  oldExpiry: '2026-03-01', newExpiry: '2028-03-01', ...over,
})
const backlogRow = (over: Partial<BacklogRow> = {}): BacklogRow => ({
  employeeId: 'e1', guardName: 'Test Guard', detachmentId: 'd1', docKey: 'nbi_clearance' as BacklogRow['docKey'], expiryDate: '2026-10-01', ...over,
})

// An in-memory once-per-week claim (the doc201_digest_claims primary key): the first claim of a week wins, a release by token frees it.
// markDelivered is a spy that succeeds (the claim lifecycle against the stale window is covered with fakeClaimsDb below).
const claimStore = () => {
  const held = new Map<string, string>()
  let n = 0
  return {
    held,
    markDelivered: vi.fn(async (_week: string, _token: string) => true),
    isEnabled: vi.fn(async () => true),
    claimWeek: vi.fn(async (week: string) => {
      if (held.has(week)) return { status: 'already_sent' as const }
      const token = `tok-${++n}`
      held.set(week, token)
      return { status: 'claimed' as const, token }
    }),
    releaseWeek: vi.fn(async (week: string, token: string) => { if (held.get(week) === token) held.delete(week) }),
  }
}

const STALE_S = DOC201_DIGEST_CLAIM_STALE_SECONDS
const quiet = () => vi.spyOn(console, 'error').mockImplementation(() => {})
beforeEach(() => { vi.restoreAllMocks() })

describe('runOffScreenDigestWithDeps', () => {
  it('count 0 sends nothing', async () => {
    const sendDigest = vi.fn()
    const loadRows = vi.fn(async () => [])
    expect(await runOffScreenDigestWithDeps({ today, loadRows, sendDigest, ...claimStore() })).toEqual({ status: 'none', count: 0 })
    expect(sendDigest).not.toHaveBeenCalled()
    expect(loadRows).toHaveBeenCalledWith({ start: '2026-11-09', endExclusive: '2026-11-16' }) // the LAST COMPLETED week
  })

  it('a failed read logs a constant message and sends nothing (never "0 changes")', async () => {
    const err = quiet()
    const sendDigest = vi.fn()
    const out = await runOffScreenDigestWithDeps({ today, loadRows: async () => { throw new Error('boom: Test Guard') }, sendDigest, ...claimStore() })
    expect(out).toEqual({ status: 'read_failed', count: 0 })
    expect(sendDigest).not.toHaveBeenCalled()
    expect(err.mock.calls[0][0]).toBe('[doc201-backlog-digest] licence off-screen read failed')
  })

  it('sends one notice with the count in the title and the changes in the body', async () => {
    const sendDigest = vi.fn(async () => {})
    const out = await runOffScreenDigestWithDeps({ today, loadRows: async () => [change(), change({ id: '2' })], sendDigest, ...claimStore() })
    expect(out).toEqual({ status: 'sent', count: 2 })
    expect(sendDigest).toHaveBeenCalledTimes(1)
    const d = (sendDigest.mock.calls[0] as unknown[])[0] as { title: string; body: string; payload: unknown }
    expect(d.title).toBe('2 licence changes made without the 201 screens last week')
    expect(d.body).toContain('Test Guard (G-0001): March 1, 2026 → March 1, 2028')
    expect(d.payload).toEqual({ week: '2026-11-09', count: 2 })
  })

  it('more than 10 changes: lists 10 and says "and N more"', async () => {
    const sendDigest = vi.fn(async () => {})
    const rows = Array.from({ length: 14 }, (_, i) => change({ id: String(i + 1) }))
    await runOffScreenDigestWithDeps({ today, loadRows: async () => rows, sendDigest, ...claimStore() })
    const d = (sendDigest.mock.calls[0] as unknown[])[0] as { title: string; body: string }
    expect(d.title).toBe('14 licence changes made without the 201 screens last week')
    expect(d.body.split('\n').filter((l) => l.startsWith('- '))).toHaveLength(10)
    expect(d.body.endsWith('and 4 more')).toBe(true)
  })

  it('a failed send is reported, not thrown', async () => {
    const err = quiet()
    const out = await runOffScreenDigestWithDeps({ today, loadRows: async () => [change()], sendDigest: async () => { throw new Error('mail down') }, ...claimStore() })
    expect(out).toEqual({ status: 'send_failed', count: 1 })
    expect(err.mock.calls[0][0]).toBe('[doc201-backlog-digest] licence off-screen notice failed')
  })
})

describe('the weekly HR notice is claimed once per ISO week (R1-B1)', () => {
  it('claims the reporting week before sending; a second run the same week sends nothing', async () => {
    const store = claimStore()
    const sendDigest = vi.fn(async () => {})
    const deps = { today, loadRows: async () => [change()], sendDigest, ...store }
    expect(await runOffScreenDigestWithDeps(deps)).toEqual({ status: 'sent', count: 1 })
    expect(store.claimWeek).toHaveBeenCalledWith('2026-W46') // the week being reported (9-15 Nov), not the week of the run
    expect(store.claimWeek.mock.invocationCallOrder[0]).toBeLessThan(sendDigest.mock.invocationCallOrder[0])
    expect(await runOffScreenDigestWithDeps(deps)).toEqual({ status: 'already_sent', count: 1 })
    expect(sendDigest).toHaveBeenCalledTimes(1)
  })

  it('two concurrent runs send once', async () => {
    const store = claimStore()
    const sendDigest = vi.fn(async () => {})
    const deps = { today, loadRows: async () => [change()], sendDigest, ...store }
    const out = await Promise.all([runOffScreenDigestWithDeps(deps), runOffScreenDigestWithDeps(deps)])
    expect(out.map((o) => o.status).sort()).toEqual(['already_sent', 'sent'])
    expect(sendDigest).toHaveBeenCalledTimes(1)
  })

  it('a failed send gives the claim back (with its token), so a retry the same week sends', async () => {
    quiet()
    const store = claimStore()
    let fail = true
    const sendDigest = vi.fn(async () => { if (fail) throw new Error('mail down') })
    const deps = { today, loadRows: async () => [change()], sendDigest, ...store }
    expect(await runOffScreenDigestWithDeps(deps)).toEqual({ status: 'send_failed', count: 1 })
    expect(store.releaseWeek).toHaveBeenCalledWith('2026-W46', 'tok-1')
    expect(store.held.size).toBe(0)
    fail = false
    expect(await runOffScreenDigestWithDeps(deps)).toEqual({ status: 'sent', count: 1 })
    expect(sendDigest).toHaveBeenCalledTimes(2)
  })

  it('a release that itself fails is logged, not thrown (the send failure is still reported)', async () => {
    const err = quiet()
    const store = claimStore()
    const out = await runOffScreenDigestWithDeps({
      today, loadRows: async () => [change()], sendDigest: async () => { throw new Error('x') },
      isEnabled: store.isEnabled, claimWeek: store.claimWeek, markDelivered: store.markDelivered, releaseWeek: async () => { throw new Error('db down') },
    })
    expect(out).toEqual({ status: 'send_failed', count: 1 })
    expect(err.mock.calls.map((c) => c[0])).toContain('[doc201-backlog-digest] licence off-screen claim release failed')
  })

  it('a claim that cannot be taken is reported as not sent and sends nothing', async () => {
    const err = quiet()
    const sendDigest = vi.fn()
    const out = await runOffScreenDigestWithDeps({
      today, loadRows: async () => [change()], sendDigest,
      isEnabled: async () => true, claimWeek: async () => { throw new Error('db down') }, releaseWeek: vi.fn(), markDelivered: vi.fn(),
    })
    expect(out).toEqual({ status: 'send_failed', count: 1 })
    expect(sendDigest).not.toHaveBeenCalled()
    expect(err.mock.calls[0][0]).toBe('[doc201-backlog-digest] licence off-screen claim failed')
  })

  it('count 0 and a failed read take no claim (a later run this week may still send)', async () => {
    quiet()
    const store = claimStore()
    await runOffScreenDigestWithDeps({ today, loadRows: async () => [], sendDigest: vi.fn(), ...store })
    await runOffScreenDigestWithDeps({ today, loadRows: async () => { throw new Error('x') }, sendDigest: vi.fn(), ...store })
    expect(store.claimWeek).not.toHaveBeenCalled()
  })
})

describe('the registry kind can be switched off (R2-F1)', () => {
  it('a disabled kind reports disabled and reads, claims and sends nothing', async () => {
    const store = claimStore()
    const loadRows = vi.fn(async () => [change()])
    const sendDigest = vi.fn()
    const out = await runOffScreenDigestWithDeps({ today, loadRows, sendDigest, ...store, isEnabled: async () => false })
    expect(out).toEqual({ status: 'disabled', count: 0 })
    expect(store.claimWeek).not.toHaveBeenCalled()
    expect(store.held.size).toBe(0)
    expect(loadRows).not.toHaveBeenCalled()
    expect(sendDigest).not.toHaveBeenCalled()
  })

  it('re-enabled later the same week, the notice still goes out (no claim was burned)', async () => {
    const store = claimStore()
    const sendDigest = vi.fn(async () => {})
    let on = false
    const deps = { today, loadRows: async () => [change()], sendDigest, ...store, isEnabled: async () => on }
    expect((await runOffScreenDigestWithDeps(deps)).status).toBe('disabled')
    on = true
    expect(await runOffScreenDigestWithDeps(deps)).toEqual({ status: 'sent', count: 1 })
    expect(sendDigest).toHaveBeenCalledTimes(1)
  })

  it('an enabled kind behaves as before', async () => {
    const store = claimStore()
    const sendDigest = vi.fn(async () => {})
    expect(await runOffScreenDigestWithDeps({ today, loadRows: async () => [change()], sendDigest, ...store })).toEqual({ status: 'sent', count: 1 })
    expect(store.isEnabled).toHaveBeenCalledTimes(1)
    expect(sendDigest).toHaveBeenCalledTimes(1)
  })

  it('a registry read failure fails closed: logged with a constant message, nothing read, claimed or sent, reported as failed', async () => {
    const err = quiet()
    const store = claimStore()
    const loadRows = vi.fn(async () => [change()])
    const sendDigest = vi.fn()
    const out = await runOffScreenDigestWithDeps({ today, loadRows, sendDigest, ...store, isEnabled: async () => { throw new Error('registry down') } })
    expect(out).toEqual({ status: 'send_failed', count: 0 })
    expect(store.claimWeek).not.toHaveBeenCalled()
    expect(loadRows).not.toHaveBeenCalled()
    expect(sendDigest).not.toHaveBeenCalled()
    expect(err.mock.calls[0][0]).toBe('[doc201-backlog-digest] licence off-screen registry read failed')
  })
})

describe('claimOffScreenWeek / releaseOffScreenWeek / markOffScreenDelivered (the doc201_digest_claim_* RPCs)', () => {
  const rpcClient = (result: { data: unknown; error: unknown }) => {
    const rpc = vi.fn(async (_fn: string, _args: Record<string, unknown>) => result)
    return { rpc }
  }
  const STALE = DOC201_DIGEST_CLAIM_STALE_SECONDS

  it('claims through doc201_digest_claim_take with the kind, the week and the shared stale window', async () => {
    const admin = rpcClient({ data: { status: 'claimed', claim_token: 'tok-a' }, error: null })
    expect(await claimOffScreenWeek(admin, '2026-W46')).toEqual({ status: 'claimed', token: 'tok-a' })
    expect(admin.rpc).toHaveBeenCalledWith('doc201_digest_claim_take', { p_kind: 'license_offscreen_digest', p_window_key: '2026-W46', p_stale_after_seconds: STALE })
  })

  it('a delivered week answers already_sent, a fresh undelivered claim answers in_progress', async () => {
    expect(await claimOffScreenWeek(rpcClient({ data: { status: 'already_sent' }, error: null }), '2026-W46')).toEqual({ status: 'already_sent' })
    expect(await claimOffScreenWeek(rpcClient({ data: { status: 'in_progress' }, error: null }), '2026-W46')).toEqual({ status: 'in_progress' })
  })

  it('throws on an error or an unknown answer (the orchestrator turns that into "send nothing")', async () => {
    await expect(claimOffScreenWeek(rpcClient({ data: null, error: { message: 'x' } }), '2026-W46')).rejects.toThrow('licence off-screen claim failed')
    await expect(claimOffScreenWeek(rpcClient({ data: { status: 'weird' }, error: null }), '2026-W46')).rejects.toThrow()
  })

  it('release goes through doc201_digest_claim_release with the token', async () => {
    const admin = rpcClient({ data: true, error: null })
    await releaseOffScreenWeek(admin, '2026-W46', 'tok-a')
    expect(admin.rpc).toHaveBeenCalledWith('doc201_digest_claim_release', { p_kind: 'license_offscreen_digest', p_window_key: '2026-W46', p_token: 'tok-a' })
  })

  it('release throws on an error', async () => {
    await expect(releaseOffScreenWeek(rpcClient({ data: null, error: { message: 'x' } }), '2026-W46', 'tok-a')).rejects.toThrow('licence off-screen claim release failed')
  })

  it('markOffScreenDelivered returns the RPC answer and throws on an error', async () => {
    const admin = rpcClient({ data: true, error: null })
    expect(await markOffScreenDelivered(admin, '2026-W46', 'tok-a')).toBe(true)
    expect(admin.rpc).toHaveBeenCalledWith('doc201_digest_claim_delivered', { p_kind: 'license_offscreen_digest', p_window_key: '2026-W46', p_token: 'tok-a' })
    expect(await markOffScreenDelivered(rpcClient({ data: false, error: null }), '2026-W46', 'tok-a')).toBe(false)
    await expect(markOffScreenDelivered(rpcClient({ data: null, error: { message: 'x' } }), '2026-W46', 'tok-a')).rejects.toThrow('licence off-screen claim delivered mark failed')
  })
})

describe('the HR notice claim lifecycle (#1904): delivered marker and stale reclaim', () => {
  const wire = () => {
    const db = fakeClaimsDb()
    return {
      db,
      claimWeek: (w: string) => claimOffScreenWeek(db, w),
      releaseWeek: (w: string, t: string) => releaseOffScreenWeek(db, w, t),
      markDelivered: (w: string, t: string) => markOffScreenDelivered(db, w, t),
      isEnabled: async () => true,
      loadRows: async () => [change()],
    }
  }

  it('marks the claim delivered only after a real delivery', async () => {
    const w = wire()
    const sendDigest = vi.fn(async () => {})
    const out = await runOffScreenDigestWithDeps({ today, ...w, sendDigest })
    expect(out).toEqual({ status: 'sent', count: 1 })
    expect(w.db.rows.get('license_offscreen_digest|2026-W46')?.delivered).toBe(true)
    expect(w.db.calls.map((c) => c.fn)).toEqual(['doc201_digest_claim_take', 'doc201_digest_claim_delivered'])
  })

  it('a failed send and a delivery-disabled result never mark delivered', async () => {
    quiet()
    const w = wire()
    await runOffScreenDigestWithDeps({ today, ...w, sendDigest: async () => { throw new Error('x') } })
    await runOffScreenDigestWithDeps({ today, ...w, sendDigest: async () => ({ skipped: 'disabled' as const }) })
    expect(w.db.calls.map((c) => c.fn)).not.toContain('doc201_digest_claim_delivered')
    expect(w.db.rows.size).toBe(0)
  })

  it('send fails AND release fails: inside the stale window a re-run is in_progress and sends nothing; after it, the claim is reclaimed and delivered', async () => {
    quiet()
    const w = wire()
    w.db.down.release = true
    expect(await runOffScreenDigestWithDeps({ today, ...w, sendDigest: async () => { throw new Error('db down') } })).toEqual({ status: 'send_failed', count: 1 })
    w.db.down.release = false

    const early = vi.fn(async () => {})
    w.db.advance(STALE_S - 1)
    expect(await runOffScreenDigestWithDeps({ today, ...w, sendDigest: early })).toEqual({ status: 'in_progress', count: 1 })
    expect(early).not.toHaveBeenCalled()

    const later = vi.fn(async () => {})
    w.db.advance(2)
    expect(await runOffScreenDigestWithDeps({ today, ...w, sendDigest: later })).toEqual({ status: 'sent', count: 1 })
    expect(later).toHaveBeenCalledOnce()
    expect(await runOffScreenDigestWithDeps({ today, ...w, sendDigest: later })).toEqual({ status: 'already_sent', count: 1 })
    expect(later).toHaveBeenCalledOnce()
  })

  it('a failed delivered-mark after a real send still reports sent, with deliveredMarkFailed and a constant log line', async () => {
    const err = quiet()
    const w = wire()
    w.db.down.delivered = true
    const out = await runOffScreenDigestWithDeps({ today, ...w, sendDigest: async () => {} })
    expect(out).toEqual({ status: 'sent', count: 1, deliveredMarkFailed: true })
    expect(err.mock.calls.map((c) => c[0])).toContain('[doc201-backlog-digest] licence off-screen claim delivered mark failed')
  })

  it('a mark that finds the claim reclaimed meanwhile (false) raises the same flag', async () => {
    quiet()
    const out = await runOffScreenDigestWithDeps({ today, ...claimStore(), loadRows: async () => [change()], sendDigest: async () => {}, markDelivered: async () => false })
    expect(out).toEqual({ status: 'sent', count: 1, deliveredMarkFailed: true })
  })

  it('in_progress from the claim sends nothing and reports in_progress', async () => {
    const sendDigest = vi.fn()
    const out = await runOffScreenDigestWithDeps({
      today, isEnabled: async () => true, loadRows: async () => [change()], sendDigest,
      claimWeek: async () => ({ status: 'in_progress' as const }), releaseWeek: vi.fn(), markDelivered: vi.fn(),
    })
    expect(out).toEqual({ status: 'in_progress', count: 1 })
    expect(sendDigest).not.toHaveBeenCalled()
  })
})

describe('runBacklogDigestWithDeps with the HR notice', () => {
  it('a rejected supervisor-backlog read does not cost HR the week notice; the run still fails with the read error (R1-F1)', async () => {
    quiet()
    const sendDigest = vi.fn(async () => {})
    const sendHr = vi.fn(async () => {})
    await expect(runBacklogDigestWithDeps({
      today,
      loadRows: async () => { throw new Error('postgrest timeout') },
      sendDigest,
      offScreen: { loadRows: async () => [change()], sendDigest: sendHr, ...claimStore() },
    })).rejects.toThrow('postgrest timeout')
    expect(sendHr).toHaveBeenCalledTimes(1)
    expect(sendDigest).not.toHaveBeenCalled()
  })

  it('a rejected trend read behaves the same', async () => {
    quiet()
    const sendHr = vi.fn(async () => {})
    await expect(runBacklogDigestWithDeps({
      today,
      loadRows: async () => [backlogRow()],
      loadTrend: async () => { throw new Error('trend failed') },
      sendDigest: async () => {},
      offScreen: { loadRows: async () => [change()], sendDigest: sendHr, ...claimStore() },
    })).rejects.toThrow('trend failed')
    expect(sendHr).toHaveBeenCalledTimes(1)
  })

  it('a rejected backlog read with a failing HR step still rethrows the backlog error (the HR failure is only logged)', async () => {
    const err = quiet()
    await expect(runBacklogDigestWithDeps({
      today,
      loadRows: async () => { throw new Error('postgrest timeout') },
      sendDigest: async () => {},
      offScreen: { loadRows: async () => { throw new Error('hr read') }, sendDigest: vi.fn(), ...claimStore() },
    })).rejects.toThrow('postgrest timeout')
    expect(err.mock.calls.map((c) => c[0])).toContain('[doc201-backlog-digest] supervisor backlog read failed; the licence notice step still ran')
  })

  it('a rejected backlog read without the offScreen dep just rethrows', async () => {
    await expect(runBacklogDigestWithDeps({ today, loadRows: async () => { throw new Error('x') }, sendDigest: async () => {} })).rejects.toThrow('x')
  })

  it('a failed licence read does not stop the supervisor digests, which are still sent', async () => {
    quiet()
    const sendDigest = vi.fn(async () => {})
    const sendHr = vi.fn()
    const out = await runBacklogDigestWithDeps({
      today,
      loadRows: async () => [backlogRow()],
      sendDigest,
      offScreen: { loadRows: async () => { throw new Error('read failed') }, sendDigest: sendHr, ...claimStore() },
    })
    expect(sendDigest).toHaveBeenCalledTimes(1)
    expect(sendHr).not.toHaveBeenCalled()
    expect(out).toMatchObject({ detachments: 1, errors: 0, license_offscreen: { status: 'read_failed', count: 0 } })
  })

  it('a failing HR send does not turn into supervisor errors; both results are reported', async () => {
    quiet()
    const sendDigest = vi.fn(async () => {})
    const out = await runBacklogDigestWithDeps({
      today,
      loadRows: async () => [backlogRow(), backlogRow({ employeeId: 'e2', detachmentId: 'd2' })],
      sendDigest,
      offScreen: { loadRows: async () => [change()], sendDigest: async () => { throw new Error('x') }, ...claimStore() },
    })
    expect(out).toMatchObject({ detachments: 2, errors: 0, license_offscreen: { status: 'send_failed', count: 1 } })
  })

  it('a supervisor send failure does not stop the HR notice', async () => {
    quiet()
    const sendHr = vi.fn(async () => {})
    const out = await runBacklogDigestWithDeps({
      today,
      loadRows: async () => [backlogRow()],
      sendDigest: async () => { throw new Error('x') },
      offScreen: { loadRows: async () => [change()], sendDigest: sendHr, ...claimStore() },
    })
    expect(out).toMatchObject({ detachments: 0, errors: 1, license_offscreen: { status: 'sent', count: 1 } })
    expect(sendHr).toHaveBeenCalledTimes(1)
  })

  it('without the offScreen dep the result is unchanged (no field)', async () => {
    const out = await runBacklogDigestWithDeps({ today, loadRows: async () => [], sendDigest: async () => {} })
    expect(out).not.toHaveProperty('license_offscreen')
  })
})

describe('loadOffScreenLastWeek', () => {
  it('reads writer=other inside [Monday 00:00 PHT, next Monday 00:00 PHT), id desc without an appended tiebreak, and maps rows', async () => {
    const calls: { eq: unknown[]; gte: unknown[]; lt: unknown[]; orders: unknown[][]; select: string } = { eq: [], gte: [], lt: [], orders: [], select: '' }
    const q: any = {
      select: (s: string) => { calls.select = s; return q },
      eq: (...a: unknown[]) => { calls.eq = a; return q },
      gte: (...a: unknown[]) => { calls.gte = a; return q },
      lt: (...a: unknown[]) => { calls.lt = a; return q },
      order: (...a: unknown[]) => { calls.orders.push(a); return q },
      range: async () => ({ data: [{ id: 3, employee_id: 'e1', old_expiry: null, new_expiry: '2028-01-01', changed_at: '2026-11-10T03:00:00Z', employees: { full_name: 'Test Guard', guard_code: 'G-1' } }], error: null, status: 200 }),
    }
    const rows = await loadOffScreenLastWeek({ from: (t: string) => { expect(t).toBe('doc201_license_changes'); return q } }, { start: '2026-11-09', endExclusive: '2026-11-16' })
    expect(rows).toEqual([change({ id: '3', guardCode: 'G-1', oldExpiry: null, newExpiry: '2028-01-01' })])
    expect(calls.select).toContain('employees!employee_id(full_name, guard_code)')
    expect(calls.eq).toEqual(['writer', 'other'])
    expect(calls.gte).toEqual(['changed_at', '2026-11-08T16:00:00.000Z'])
    expect(calls.lt).toEqual(['changed_at', '2026-11-15T16:00:00.000Z'])
    expect(calls.orders).toEqual([['id', { ascending: false }]])
  })

  it('throws on a read error (the orchestrator turns it into "send nothing")', async () => {
    const q: any = { select: () => q, eq: () => q, gte: () => q, lt: () => q, order: () => q, range: async () => ({ data: null, error: { message: 'x' }, status: 500 }) }
    await expect(loadOffScreenLastWeek({ from: () => q }, { start: '2026-11-09', endExclusive: '2026-11-16' })).rejects.toThrow()
  })
})

describe('runOffScreenDigestWithDeps: delivery reports the kind disabled', () => {
  it('releases the week claim and reports disabled instead of sent', async () => {
    const store = claimStore()
    const sendDigest = vi.fn(async () => ({ skipped: 'disabled' as const }))
    const out = await runOffScreenDigestWithDeps({ today, loadRows: async () => [change()], sendDigest, ...store })
    expect(out).toEqual({ status: 'disabled', count: 1 })
    expect(store.releaseWeek).toHaveBeenCalledTimes(1)
    expect(store.held.size).toBe(0)
  })
})
