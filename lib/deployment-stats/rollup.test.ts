import { describe, it, expect } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import {
  resolveRollupWindow,
  assessStaleSources,
  countDayEvents,
  ROLLUP_MAX_DAYS,
  ROLLUP_STALE_ALERT_WINDOW_DAYS,
  ROLLUP_TRAILING_DAYS,
  type RollupSourceCheck,
} from './rollup'

const TODAY = '2026-08-18'

function check(day: string, over: Partial<RollupSourceCheck> = {}): RollupSourceCheck {
  return { day, demandRows: 300, kpiRows: 3, movementRows: 12, statRowsWritten: 60, ...over }
}

describe('resolveRollupWindow', () => {
  it('defaults to the trailing window ending yesterday — late filings must land on their day', () => {
    // 120 days back from 2026-08-17 is 2026-04-20; the window must reach past
    // the ~47-day average lag of a sheet-dated AWOL-permanent exit with room.
    expect(ROLLUP_TRAILING_DAYS).toBeGreaterThanOrEqual(90)
    expect(resolveRollupWindow({}, TODAY)).toEqual({
      from: '2026-04-20', to: '2026-08-17', days: ROLLUP_TRAILING_DAYS,
    })
  })

  it('clamps `to` to yesterday — today is still happening', () => {
    expect(resolveRollupWindow({ to: '2026-08-18' }, TODAY).to).toBe('2026-08-17')
    expect(resolveRollupWindow({ to: '2026-09-01' }, TODAY).to).toBe('2026-08-17')
  })

  it('?days=N walks back from yesterday', () => {
    expect(resolveRollupWindow({ days: 3 }, TODAY)).toEqual({ from: '2026-08-15', to: '2026-08-17', days: 3 })
  })

  it('?from/?to gives an explicit window', () => {
    expect(resolveRollupWindow({ from: '2026-08-01', to: '2026-08-05' }, TODAY)).toEqual({
      from: '2026-08-01', to: '2026-08-05', days: 5,
    })
  })

  it('caps the span by moving `from` forward', () => {
    const w = resolveRollupWindow({ from: '2026-01-01' }, TODAY)
    expect(w.days).toBe(ROLLUP_MAX_DAYS)
    expect(w.to).toBe('2026-08-17')
  })

  it('throws loudly on garbage rather than computing something else', () => {
    expect(() => resolveRollupWindow({ from: 'yesterday' }, TODAY)).toThrow(/Invalid/)
    expect(() => resolveRollupWindow({ from: '2026-08-10', to: '2026-08-01' }, TODAY)).toThrow(/Empty window/)
  })
})

describe('assessStaleSources', () => {
  it('is clean when every source has rows', () => {
    expect(assessStaleSources([check('2026-08-17')], TODAY)).toEqual({ degraded: false, detail: null })
  })

  it('degrades on an empty demand_snapshots day and names the cost', () => {
    const { degraded, detail } = assessStaleSources([check('2026-08-17', { demandRows: 0 })], TODAY)
    expect(degraded).toBe(true)
    expect(detail).toContain('2026-08-17')
    expect(detail).toContain('demand_snapshots')
    expect(detail).toContain('lacking-relievers')
  })

  it('degrades on an empty kpi_daily_snapshots day', () => {
    const { degraded, detail } = assessStaleSources([check('2026-08-17', { kpiRows: 0 })], TODAY)
    expect(degraded).toBe(true)
    expect(detail).toContain('guard balance')
  })

  it('does NOT degrade on a day with no movement events — indistinguishable from a filing gap', () => {
    expect(assessStaleSources([check('2026-08-17', { movementRows: 0 })], TODAY).degraded).toBe(false)
  })

  it('never alarms on the movement count — a zero-filled quiet day (stat rows written, no events) is clean', () => {
    // From the 2026-08-13 floor a quiet day writes zero rows for every movement metric, so statRowsWritten stays
    // positive while movementRows is 0 (and an import-heavy day can report many events): none of it is a verdict.
    for (const movementRows of [0, 1, 12, 500]) {
      expect(assessStaleSources([check('2026-08-17', { movementRows, statRowsWritten: 14 })], TODAY)).toEqual({
        degraded: false,
        detail: null,
      })
    }
    // ...while the same day with a silent upstream snapshot still degrades, whatever the movement count.
    expect(assessStaleSources([check('2026-08-17', { movementRows: 0, kpiRows: 0 })], TODAY).degraded).toBe(true)
  })

  it('ignores stale sources on days older than the alert window — backfills must not alarm about known-sparse history', () => {
    const oldDay = '2026-05-01'
    expect(oldDay < `2026-08-${18 - ROLLUP_STALE_ALERT_WINDOW_DAYS}`).toBe(true)
    expect(assessStaleSources([check(oldDay, { demandRows: 0, kpiRows: 0 })], TODAY).degraded).toBe(false)
  })

  it('folds multiple bad days into one detail', () => {
    const { detail } = assessStaleSources(
      [check('2026-08-16', { demandRows: 0 }), check('2026-08-17', { kpiRows: 0 })],
      TODAY,
    )
    expect(detail).toContain('2026-08-16')
    expect(detail).toContain('2026-08-17')
  })
})

// ---------------------------------------------------------------------------
// countDayEvents — distinct events via deployment_stat_events_for_day(), old-schema fallback
// ---------------------------------------------------------------------------

type Page = { data: Array<{ event_key: string | null }> | null; error: { code?: string; message: string } | null; status: number }

/** A fake service client: `rpc(...)` is a pageable builder over `rows` (or a fixed error); `from(view)` answers the
 *  fallback's head-count. Records what was asked. */
function fakeSb(opts: {
  rows?: Array<{ event_key: string | null }>
  rpcError?: { code?: string; message: string }
  viewCount?: number
}) {
  const calls = {
    rpc: [] as Array<{ fn: string; args: unknown }>,
    ranges: [] as Array<[number, number]>,
    orders: [] as string[],
    view: [] as Array<{ table: string; filter: [string, unknown] | null }>,
  }
  const sb = {
    rpc(fn: string, args: unknown) {
      calls.rpc.push({ fn, args })
      const b = {
        select: () => b,
        order: (col: string) => { calls.orders.push(col); return b },
        range: async (from: number, to: number): Promise<Page> => {
          calls.ranges.push([from, to])
          if (opts.rpcError) return { data: null, error: opts.rpcError, status: 404 }
          return { data: (opts.rows ?? []).slice(from, to + 1), error: null, status: 200 }
        },
      }
      return b
    },
    from(table: string) {
      const rec = { table, filter: null as [string, unknown] | null }
      calls.view.push(rec)
      const q = {
        select: () => q,
        eq: (col: string, v: unknown) => { rec.filter = [col, v]; return q },
        then: (resolve: (r: { count: number; error: null }) => unknown) => resolve({ count: opts.viewCount ?? 0, error: null }),
      }
      return q
    },
  }
  return { sb: sb as unknown as SupabaseClient, calls }
}

describe('countDayEvents', () => {
  it('asks the single-day helper for the day and counts DISTINCT events, not expanded rows', async () => {
    // One spread import event (r:7) shows up in several rows (arms, windows) — it is one event.
    const { sb, calls } = fakeSb({
      rows: [{ event_key: 'm:1' }, { event_key: 'r:7' }, { event_key: 'r:7' }, { event_key: 'r:7' }, { event_key: 'x:3' }],
    })
    expect(await countDayEvents(sb, '2026-10-20')).toBe(3)
    expect(calls.rpc).toEqual([{ fn: 'deployment_stat_events_for_day', args: { p_day: '2026-10-20' } }])
    expect(calls.view).toEqual([]) // never touched the all-days view
  })

  it('counts a quiet day as 0', async () => {
    expect(await countDayEvents(fakeSb({ rows: [] }).sb, '2026-10-20')).toBe(0)
  })

  it('pages past the 1000-row response cap with a stable event_key order', async () => {
    const rows = Array.from({ length: 2300 }, (_, i) => ({ event_key: `r:${String(i).padStart(5, '0')}` }))
    const { sb, calls } = fakeSb({ rows })
    expect(await countDayEvents(sb, '2026-10-20')).toBe(2300)
    expect(calls.ranges).toEqual([[0, 999], [1000, 1999], [2000, 2999]])
    expect(calls.orders.every((c) => c === 'event_key')).toBe(true)
  })

  it.each(['PGRST202', '42883'])('old schema (%s: no such function) falls back to counting the view rows for the day', async (code) => {
    const { sb, calls } = fakeSb({ rpcError: { code, message: 'Could not find the function' }, viewCount: 4 })
    expect(await countDayEvents(sb, '2026-10-20')).toBe(4)
    expect(calls.view).toEqual([{ table: 'v_deployment_stat_events', filter: ['stat_day', '2026-10-20'] }])
  })

  it('any other failure is loud — never a fallback that would hide a broken helper', async () => {
    const { sb, calls } = fakeSb({ rpcError: { code: '57014', message: 'canceling statement due to statement timeout' } })
    await expect(countDayEvents(sb, '2026-10-20')).rejects.toThrow(/deployment_stat_events_for_day\(2026-10-20\) failed/)
    expect(calls.view).toEqual([])
  })
})
