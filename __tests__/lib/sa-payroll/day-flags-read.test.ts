import { describe, it, expect } from 'vitest'
import { flagsByDate, loadOpenFlagsForDmc } from '@/lib/sa-payroll/day-flags-read'

type Calls = { eq: unknown[][]; is: unknown[][]; order: unknown[][]; table: string[] }
function fakeClient(result: unknown, calls: Calls | null = null) {
  const b: Record<string, unknown> = {}
  b.select = () => b
  b.eq = (...a: unknown[]) => { calls?.eq.push(a); return b }
  b.is = (...a: unknown[]) => { calls?.is.push(a); return b }
  b.order = (...a: unknown[]) => { calls?.order.push(a); return b }
  b.then = (res: (v: unknown) => unknown, rej: (e: unknown) => unknown) => Promise.resolve(result).then(res, rej)
  return { from: (t: string) => { calls?.table.push(t); return b } } as never
}
const ROW = { id: 'f1', dmc_id: 'd1', work_date: '2026-11-03', note: 'n', flagged_by: 'u1', flagged_at: '2026-11-03T01:00:00Z' }

describe('loadOpenFlagsForDmc', () => {
  it('maps rows and reads only OPEN flags of that DMC with a unique ordering', async () => {
    const calls: Calls = { eq: [], is: [], order: [], table: [] }
    const r = await loadOpenFlagsForDmc(fakeClient({ data: [ROW], error: null, status: 200 }, calls), 'd1')
    expect(r).toEqual({ ok: true, flags: [{ id: 'f1', dmcId: 'd1', workDate: '2026-11-03', note: 'n', flaggedBy: 'u1', flaggedAt: '2026-11-03T01:00:00Z' }] })
    expect(calls.table).toEqual(['sa_payroll_day_flags'])
    expect(calls.eq).toEqual([['dmc_id', 'd1']])
    expect(calls.is).toEqual([['cleared_at', null]])
    expect(calls.order.map((o) => o[0])).toEqual(['work_date', 'id'])
  })
  it('an empty result is ok with no flags', async () => {
    expect(await loadOpenFlagsForDmc(fakeClient({ data: [], error: null, status: 200 }), 'd1')).toEqual({ ok: true, flags: [] })
  })
  it('a failed read is unknown, never "no flags"', async () => {
    expect(await loadOpenFlagsForDmc(fakeClient({ data: null, error: { code: 'x' }, status: 500 }), 'd1')).toEqual({ ok: false })
    expect(await loadOpenFlagsForDmc(fakeClient({ data: null, error: null, status: 0 }), 'd1')).toEqual({ ok: false })
    expect(await loadOpenFlagsForDmc(fakeClient({ data: null, error: null, status: 200 }), 'd1')).toEqual({ ok: false })
  })
  it('a thrown request is unknown too', async () => {
    const boom = { from: () => ({ select: () => { throw new Error('down') } }) } as never
    expect(await loadOpenFlagsForDmc(boom, 'd1')).toEqual({ ok: false })
  })
})
describe('flagsByDate', () => {
  it('keys by work date', () => {
    const rows = [{ id: 'f1', dmcId: 'd1', workDate: '2026-11-03', note: 'a', flaggedBy: 'u', flaggedAt: 't' }]
    expect(flagsByDate(rows)['2026-11-03'].note).toBe('a')
  })
})
