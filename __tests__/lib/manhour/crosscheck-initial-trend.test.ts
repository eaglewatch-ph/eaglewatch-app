// __tests__/lib/manhour/crosscheck-initial-trend.test.ts
import { describe, it, expect } from 'vitest'
import { runInitialCrosscheckTrend } from '@/lib/manhour/crosscheck-trend-query'

// Fake client: the numerator RPC answers with rows only when the window starts
// on or before `dataFrom`; every call's p_from is recorded.
function fakeClient(dataFrom: string | null) {
  const calls: string[] = []
  const client = {
    rpc: async (fn: string, args: { p_from: string }) => {
      if (fn === 'manhour_crosscheck_trend') calls.push(args.p_from)
      const hit = dataFrom !== null && args.p_from <= dataFrom
      return { data: fn === 'manhour_crosscheck_trend' && hit ? [{ group_key: 'd1', bucket: 'x', count: 1 }] : [], error: null }
    },
  }
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return { client: client as any, calls }
}

const base = { todayIso: '2026-09-28', groupBy: 'detachment' as const, detachmentIds: null }

describe('runInitialCrosscheckTrend', () => {
  it('keeps the 12 window (one query) when it already has violations', async () => {
    const { client, calls } = fakeClient('2026-09-01')
    const r = await runInitialCrosscheckTrend(client, base)
    expect(r).toMatchObject({ windowSize: 12, autoExtended: false })
    expect(r.numerator).toHaveLength(1)
    expect(calls).toHaveLength(1)
  })

  it('widens to 24 when the 12 window is empty but older data exists (prod: Feb 2026 only)', async () => {
    const { client, calls } = fakeClient('2026-02-01')
    const r = await runInitialCrosscheckTrend(client, base)
    expect(r).toMatchObject({ windowSize: 24, autoExtended: true })
    expect(r.numerator).toHaveLength(1)
    expect(calls).toHaveLength(2)
    expect(calls[1] < calls[0]).toBe(true)
  })

  it('stays on 12 (not extended) when both windows are empty', async () => {
    const { client } = emptyTrendClient(null)
    const r = await runInitialCrosscheckTrend(client, base)
    expect(r).toMatchObject({ windowSize: 12, autoExtended: false })
    expect(r.numerator).toHaveLength(0)
  })
})

// A client whose trend RPCs are always empty, plus a biometric_violations
// reader that returns `latest` and records any `.in()` scope it was given.
function emptyTrendClient(latest: string | null, opts: { error?: boolean } = {}) {
  const scoped: unknown[] = []
  const builder = {
    select: () => builder,
    order: () => builder,
    limit: () => builder,
    in: (_col: string, ids: unknown) => { scoped.push(ids); return builder },
    then: (resolve: (v: unknown) => void) => resolve(
      opts.error ? { data: null, error: { message: 'boom' } } : { data: latest ? [{ work_date: latest }] : [], error: null },
    ),
  }
  const client = {
    rpc: async () => ({ data: [], error: null }),
    from: (t: string) => { if (t !== 'biometric_violations') throw new Error(t); return builder },
  }
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return { client: client as any, scoped }
}

describe('runInitialCrosscheckTrend — latestViolationDate', () => {
  it('names the newest violation when both windows are empty', async () => {
    const { client } = emptyTrendClient('2025-06-30')
    const r = await runInitialCrosscheckTrend(client, base)
    expect(r.latestViolationDate).toBe('2025-06-30')
  })

  it('scopes that lookup to the supervisor\'s detachments', async () => {
    const { client, scoped } = emptyTrendClient('2025-06-30')
    await runInitialCrosscheckTrend(client, { ...base, detachmentIds: ['a', 'b'] })
    expect(scoped).toEqual([['a', 'b']])
  })

  it('is null when nothing is on record or the read fails', async () => {
    expect((await runInitialCrosscheckTrend(emptyTrendClient(null).client, base)).latestViolationDate).toBeNull()
    expect((await runInitialCrosscheckTrend(emptyTrendClient('2025-06-30', { error: true }).client, base)).latestViolationDate).toBeNull()
  })

  it('is not looked up when a window has data', async () => {
    const { client } = fakeClient('2026-09-01')
    // fakeClient has no from(); a lookup would throw.
    expect((await runInitialCrosscheckTrend(client, base)).latestViolationDate).toBeNull()
  })
})
