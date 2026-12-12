import { describe, it, expect, vi, beforeEach } from 'vitest'
import { runPeriodAutoClose } from './period-auto-close-run'

type Period = { id: string; status: string; end_date: string; batch_id: string | null }
type Batch = { id: string; period_close_grace_days: number | null }
type Call = {
  p_id: string; p_expected_end: string; p_expected_batch: string | null; p_grace_days: number
  p_expected_batch_grace: number | null; p_expected_default_raw: string | null
}

/** A minimal service-role client over in-memory tables: just the query shapes the run uses, and the close RPC. */
function fakeSb(opts: {
  setting?: { value: string } | null
  settingError?: boolean
  /** app_settings payroll_period_auto_close_enabled row */
  switchRow?: { value: string } | null
  switchError?: boolean
  periods: Period[]
  batches?: Batch[]
  /** ids whose row is edited / closed / reopened between the scan and the RPC (the compare-and-swap misses) */
  changedMeanwhile?: string[]
  /** ids whose RPC call fails */
  rpcErrors?: string[]
}) {
  const calls: Call[] = []
  const sb = {
    rpc: async (fn: string, args: Call) => {
      if (fn !== 'auto_close_payroll_period') throw new Error('unexpected rpc')
      calls.push(args)
      if (opts.rpcErrors?.includes(args.p_id)) return { data: null, error: { message: 'boom' } }
      return { data: opts.changedMeanwhile?.includes(args.p_id) ? 'changed' : 'closed', error: null }
    },
    from(table: string) {
      const state: { filters: Array<[string, string, unknown]> } = { filters: [] }
      const q: Record<string, unknown> = {
        select: () => q,
        eq: (c: string, v: unknown) => { state.filters.push([c, 'eq', v]); return q },
        lt: (c: string, v: unknown) => { state.filters.push([c, 'lt', v]); return q },
        order: () => q,
        range: () => q,
        maybeSingle: async () => {
          if (table !== 'app_settings') throw new Error('unexpected table')
          const key = String(state.filters.find((f) => f[0] === 'key')?.[2])
          if (key === 'payroll_period_auto_close_enabled') {
            return opts.switchError
              ? { data: null, error: { message: 'boom' }, status: 500 }
              : { data: opts.switchRow ?? null, error: null, status: 200 }
          }
          return opts.settingError
            ? { data: null, error: { message: 'boom' }, status: 500 }
            : { data: opts.setting ?? null, error: null, status: 200 }
        },
        then: (resolve: (v: unknown) => unknown) => {
          let data: unknown[] = []
          if (table === 'payroll_batches') data = opts.batches ?? []
          if (table === 'payroll_periods') {
            const lt = state.filters.find((f) => f[1] === 'lt')
            data = opts.periods.filter((p) => p.status === 'open' && (!lt || p.end_date < String(lt[2])))
          }
          return Promise.resolve({ data, error: null, status: 200 }).then(resolve)
        },
      }
      return q
    },
  }
  return { sb, calls }
}

const P = (id: string, end_date: string, batch_id: string | null = null): Period => ({ id, status: 'open', end_date, batch_id })

beforeEach(() => {
  vi.spyOn(console, 'error').mockImplementation(() => {})
})

describe('runPeriodAutoClose', () => {
  it('closes only the due periods, one RPC each, carrying the scanned end date, batch, grace days and grace configuration', async () => {
    const { sb, calls } = fakeSb({
      periods: [P('old', '2026-11-06'), P('edge', '2026-11-07'), P('fresh', '2026-11-18'), P('b-override', '2026-11-06', 'b1')],
      batches: [{ id: 'b1', period_close_grace_days: 30 }],
    })
    const r = await runPeriodAutoClose(sb, '2026-11-12') // default 5 (no setting row): 6 Nov due, 7 Nov not yet, batch b1 holds 30 days
    expect(calls).toEqual([{
      p_id: 'old', p_expected_end: '2026-11-06', p_expected_batch: null, p_grace_days: 5,
      p_expected_batch_grace: null, p_expected_default_raw: null,
    }])
    expect(r).toMatchObject({ closed: 1, errors: 0, degraded: false, defaultGraceDays: 5 })
  })

  it('passes the scanned batch override and the raw Settings value (as stored) to the close call', async () => {
    const { sb, calls } = fakeSb({
      setting: { value: ' 2 ' },
      periods: [P('a', '2026-11-01', 'b1')],
      batches: [{ id: 'b1', period_close_grace_days: 3 }],
    })
    await runPeriodAutoClose(sb, '2026-11-12')
    expect(calls[0]).toMatchObject({ p_grace_days: 3, p_expected_batch_grace: 3, p_expected_default_raw: ' 2 ' })
  })

  it('uses the Settings value when the row exists', async () => {
    const { sb, calls } = fakeSb({ setting: { value: '1' }, periods: [P('a', '2026-11-10')] })
    await runPeriodAutoClose(sb, '2026-11-12')
    expect(calls.map((c) => c.p_id)).toEqual(['a'])
  })

  it('a failed Settings read closes nothing and skips the run as degraded (never a guessed default)', async () => {
    const { sb, calls } = fakeSb({ settingError: true, periods: [P('old', '2026-01-01')] })
    const r = await runPeriodAutoClose(sb, '2026-11-12')
    expect(calls).toEqual([])
    expect(r).toMatchObject({ closed: 0, skipped: 'settings_unreadable', degraded: true })
  })

  it('a period edited between the scan and the close (the RPC answers changed) is not counted closed', async () => {
    const { sb } = fakeSb({ periods: [P('race', '2026-11-01'), P('ok', '2026-11-01')], changedMeanwhile: ['race'] })
    const r = await runPeriodAutoClose(sb, '2026-11-12')
    expect(r).toMatchObject({ closed: 1, alreadyChanged: 1, errors: 0, degraded: false })
  })

  it('an RPC error counts as a failure, the run goes on and is reported degraded', async () => {
    const { sb, calls } = fakeSb({ periods: [P('bad', '2026-11-01'), P('ok', '2026-11-01')], rpcErrors: ['bad'] })
    const r = await runPeriodAutoClose(sb, '2026-11-12')
    expect(calls).toHaveLength(2)
    expect(r).toMatchObject({ closed: 1, errors: 1, degraded: true })
  })

  it('kill switch off (false) closes nothing and skips the run, not degraded', async () => {
    const { sb, calls } = fakeSb({ switchRow: { value: 'false' }, periods: [P('old', '2026-01-01')] })
    const r = await runPeriodAutoClose(sb, '2026-11-12')
    expect(calls).toEqual([])
    expect(r).toMatchObject({ closed: 0, skipped: 'disabled', degraded: false })
  })

  it('an unrecognised kill-switch value or a failed read closes nothing and reports degraded', async () => {
    for (const opts of [{ switchRow: { value: 'off' } }, { switchError: true }]) {
      const { sb, calls } = fakeSb({ ...opts, periods: [P('old', '2026-01-01')] })
      const r = await runPeriodAutoClose(sb, '2026-11-12')
      expect(calls).toEqual([])
      expect(r).toMatchObject({ closed: 0, degraded: true })
    }
  })
})
