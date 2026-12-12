import { describe, expect, it, vi } from 'vitest'

// notifyAdmins pulls in email, audit and registry code; the reconcile logic is tested with an injected notifier.
vi.mock('@/lib/notifications/admin-notify', () => ({ notifyAdmins: vi.fn() }))
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: vi.fn() }))

import { RECONCILE_SAFETY_MARGIN_MS, runDailyReconcile, type McdoNotice } from '../events'

function fakeClient(summary: Record<string, unknown> | null, errorCount: number, rpcError: unknown = null) {
  const lt = vi.fn(async (_col: string, _until: string) => ({ count: errorCount, error: null }))
  const gte = vi.fn((_col: string, _since: string) => ({ lt }))
  return {
    gte,
    lt,
    client: {
      rpc: vi.fn(async () => ({ data: summary, error: rpcError })),
      from: vi.fn(() => ({ select: () => ({ gte }) })),
    },
  }
}

const CLEAN = { inserted: 0, to_not_eligible: 0, to_received: 0, flagged_locked: 0, client_changed: false, client_unresolved: false, trigger_repaired: 0, trigger_repair_failed: 0 }

describe('runDailyReconcile', () => {
  it('raises no notice when nothing was repaired and no trigger error is new', async () => {
    const notify = vi.fn(async (_n: McdoNotice) => true)
    const { client } = fakeClient(CLEAN, 0)
    const r = await runDailyReconcile({ nowIso: '2026-11-12T00:00:00Z' }, { client, notify })
    expect(notify).not.toHaveBeenCalled()
    expect(r).toMatchObject({ repairs: 0, triggerErrors: 0, noticed: false })
  })

  it('counts repaired trigger failures (#2008) as repairs and names the ones that could not be repaired', async () => {
    const notify = vi.fn(async (_n: McdoNotice) => true)
    const { client } = fakeClient({ ...CLEAN, trigger_repaired: 2, trigger_repair_failed: 1 }, 0)
    const r = await runDailyReconcile({}, { client, notify })
    expect(r).toMatchObject({ repairs: 2, noticed: true })
    expect(notify.mock.calls[0]![0]).toMatchObject({ payload: { trigger_repaired: 2, trigger_repair_failed: 1 } })
    expect(notify.mock.calls[0]![0].body).toContain('2 approval errors repaired')
    expect(notify.mock.calls[0]![0].body).toContain('1 could not be repaired yet')
  })

  it('keeps raising the notice while a repair keeps failing, even with no new trigger error (R1-F1: the fenced report stays held)', async () => {
    const notify = vi.fn(async (_n: McdoNotice) => true)
    const { client } = fakeClient({ ...CLEAN, trigger_repair_failed: 1 }, 0)
    const r = await runDailyReconcile({}, { client, notify })
    expect(r).toMatchObject({ repairs: 0, triggerErrors: 0, noticed: true })
    expect(notify.mock.calls[0]![0].body).toContain('1 could not be repaired yet')
  })

  it('raises ONE reconcile_repaired notice when rows were repaired', async () => {
    const notify = vi.fn(async (_n: McdoNotice) => true)
    const { client } = fakeClient({ ...CLEAN, inserted: 2, flagged_locked: 1 }, 0)
    const r = await runDailyReconcile({}, { client, notify })
    expect(notify).toHaveBeenCalledTimes(1)
    expect(notify.mock.calls[0]![0]).toMatchObject({ kind: 'reconcile_repaired', payload: { inserted: 2, flagged_locked: 1, trigger_errors: 0 } })
    expect(r).toMatchObject({ repairs: 3, noticed: true })
  })

  it('raises the notice for a new trigger error alone, and counts a client change as a repair', async () => {
    const a = vi.fn(async (_n: McdoNotice) => true)
    await runDailyReconcile({}, { client: fakeClient(CLEAN, 2).client, notify: a })
    expect(a).toHaveBeenCalledTimes(1)

    const b = vi.fn(async (_n: McdoNotice) => true)
    await runDailyReconcile({}, { client: fakeClient({ ...CLEAN, client_changed: true }, 0).client, notify: b })
    expect(b).toHaveBeenCalledTimes(1)
  })

  it('looks back 26 hours from the injected clock', async () => {
    const { client, gte } = fakeClient(CLEAN, 0)
    await runDailyReconcile({ nowIso: '2026-11-12T12:00:00Z' }, { client, notify: vi.fn(async (_n: McdoNotice) => true) })
    expect(gte).toHaveBeenCalledWith('created_at', '2026-11-11T10:00:00.000Z')
  })

  it('looks back from the previous reconcile boundary and stops at this run (#2133): no row is reported twice, a skipped day is not lost', async () => {
    const { client, gte, lt } = fakeClient(CLEAN, 0)
    const notify = vi.fn(async (_n: McdoNotice) => true)
    // yesterday's run was at 06:10 PHT; today's is 06:30 PHT: the window is exactly that gap (not 26 h, which would re-read yesterday's 05:00 row)
    await runDailyReconcile({ nowIso: '2026-11-12T22:30:00Z', sinceIso: '2026-11-11T22:10:00Z' }, { client, notify })
    expect(gte).toHaveBeenCalledWith('created_at', '2026-11-11T22:10:00.000Z')
    expect(lt).toHaveBeenCalledWith('created_at', new Date(Date.parse('2026-11-12T22:30:00Z') - RECONCILE_SAFETY_MARGIN_MS).toISOString())
    // two days skipped: the window is the whole gap, longer than 26 h
    await runDailyReconcile({ nowIso: '2026-11-14T22:30:00Z', sinceIso: '2026-11-11T22:10:00Z' }, { client, notify })
    expect(gte).toHaveBeenLastCalledWith('created_at', '2026-11-11T22:10:00.000Z')
    // an unusable boundary (garbage, or in the future) falls back to the fixed 26 h
    await runDailyReconcile({ nowIso: '2026-11-12T12:00:00Z', sinceIso: 'not a date' }, { client, notify })
    expect(gte).toHaveBeenLastCalledWith('created_at', '2026-11-11T10:00:00.000Z')
    await runDailyReconcile({ nowIso: '2026-11-12T12:00:00Z', sinceIso: '2026-11-13T00:00:00Z' }, { client, notify })
    expect(gte).toHaveBeenLastCalledWith('created_at', '2026-11-11T10:00:00.000Z')
  })

  it('ends the window a safety margin before now and returns that end, so a row committed after this run is read by the next one (R1-B1)', async () => {
    const { client, gte, lt } = fakeClient(CLEAN, 0)
    const nowIso = '2026-11-12T22:30:00Z'
    const first = await runDailyReconcile({ nowIso }, { client, notify: vi.fn(async (_n: McdoNotice) => true) })
    const endIso = new Date(Date.parse(nowIso) - RECONCILE_SAFETY_MARGIN_MS).toISOString()
    expect(RECONCILE_SAFETY_MARGIN_MS).toBeGreaterThanOrEqual(2 * 60_000)
    expect(lt).toHaveBeenLastCalledWith('created_at', endIso)
    expect(first.windowEndIso).toBe(endIso)
    // A trigger error whose created_at (transaction start) is just before this run's now but which committed after its count: the next run
    // starts at the returned window end (not at nowIso), so that row (created_at in [windowEnd, nowIso)) falls inside the next window.
    await runDailyReconcile({ nowIso: '2026-11-13T22:30:00Z', sinceIso: first.windowEndIso }, { client, notify: vi.fn(async (_n: McdoNotice) => true) })
    expect(gte).toHaveBeenLastCalledWith('created_at', endIso)
    expect(Date.parse(endIso)).toBeLessThan(Date.parse(nowIso))
  })

  it('returns the window start it used: the saved boundary when usable, the 26 h fallback otherwise (R2-B1)', async () => {
    const notify = vi.fn(async (_n: McdoNotice) => true)
    const saved = await runDailyReconcile({ nowIso: '2026-11-12T22:30:00Z', sinceIso: '2026-11-11T22:10:00Z' }, { client: fakeClient(CLEAN, 0).client, notify })
    expect(saved.windowStartIso).toBe('2026-11-11T22:10:00.000Z')
    const first = await runDailyReconcile({ nowIso: '2026-11-12T12:00:00Z' }, { client: fakeClient(CLEAN, 0).client, notify })
    expect(first.windowStartIso).toBe('2026-11-11T10:00:00.000Z')
    const garbage = await runDailyReconcile({ nowIso: '2026-11-12T12:00:00Z', sinceIso: 'not a date' }, { client: fakeClient(CLEAN, 0).client, notify })
    expect(garbage.windowStartIso).toBe('2026-11-11T10:00:00.000Z')
    const future = await runDailyReconcile({ nowIso: '2026-11-12T12:00:00Z', sinceIso: '2026-11-13T00:00:00Z' }, { client: fakeClient(CLEAN, 0).client, notify })
    expect(future.windowStartIso).toBe('2026-11-11T10:00:00.000Z')
  })

  it('throws (constant message) when the RPC fails, without a notice', async () => {
    const notify = vi.fn(async (_n: McdoNotice) => true)
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const { client } = fakeClient(null, 0, { code: '42501' })
    await expect(runDailyReconcile({}, { client, notify })).rejects.toThrow('mcdo_reconcile failed')
    spy.mockRestore()
    expect(notify).not.toHaveBeenCalled()
  })
})
