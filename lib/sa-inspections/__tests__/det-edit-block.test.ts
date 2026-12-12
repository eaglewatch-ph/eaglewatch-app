import { describe, it, expect } from 'vitest'
import { detEditBlock } from '../det-edit-block'

const TODAY = '2026-11-17'
const period = { start_date: '2026-11-01', end_date: '2026-11-15', period_code: 'NOV-A' }
const dmc = (over: Record<string, unknown> = {}) => ({
  payroll_period_id: 'p1', submitted_at: '2026-11-16T01:00:00Z', review_status: 'pending', payroll_periods: period, ...over,
})
// A thenable chain: every builder method returns the chain, awaiting yields the result.
const client = (result: unknown) => {
  const chain: Record<string, unknown> = {}
  for (const m of ['select', 'eq', 'lte', 'gte', 'or']) chain[m] = () => chain
  chain.then = (res: (v: unknown) => unknown) => Promise.resolve(result).then(res)
  return { from: () => chain }
}
const row = (over: Record<string, unknown> = {}) => ({ sa_id: 'sa-1', visit_date: '2026-11-14', submitted_at: '2026-11-14T08:00:00Z', ...over })

describe('detEditBlock', () => {
  it('admins are never blocked and read nothing', async () => {
    expect(await detEditBlock(null, row({ visit_date: '2026-01-01' }), { isAdmin: true, today: TODAY })).toBeNull()
  })
  it('a row older than 7 days is too_old without a DMC read', async () => {
    expect(await detEditBlock(null, row({ visit_date: '2026-11-09' }), { isAdmin: false, today: TODAY })).toBe('too_old')
  })
  it('exactly 7 days old passes the window', async () => {
    expect(await detEditBlock(client({ data: [], error: null }), row({ visit_date: '2026-11-10' }), { isAdmin: false, today: TODAY })).toBeNull()
  })
  it('an undated row is judged by its filing day', async () => {
    expect(await detEditBlock(null, row({ visit_date: null, submitted_at: '2026-11-01T02:00:00Z' }), { isAdmin: false, today: TODAY })).toBe('too_old')
  })
  it('a submitted or approved period locks; a draft does not', async () => {
    expect(await detEditBlock(client({ data: [dmc()], error: null }), row(), { isAdmin: false, today: TODAY })).toBe('period_locked')
    expect(await detEditBlock(client({ data: [dmc({ review_status: 'approved' })], error: null }), row(), { isAdmin: false, today: TODAY })).toBe('period_locked')
    expect(await detEditBlock(client({ data: [dmc({ submitted_at: null })], error: null }), row(), { isAdmin: false, today: TODAY })).toBeNull()
  })
  it('a failed lookup (or a row with no SA) is unknown, never allowed', async () => {
    expect(await detEditBlock(client({ data: null, error: { message: 'x' }, status: 500 }), row(), { isAdmin: false, today: TODAY })).toBe('unknown')
    expect(await detEditBlock(null, row({ sa_id: null }), { isAdmin: false, today: TODAY })).toBe('unknown')
  })
})
