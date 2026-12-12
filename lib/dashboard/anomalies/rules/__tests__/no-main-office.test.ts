import { describe, it, expect } from 'vitest'
import { noMainOfficeRule } from '../no-main-office'
import { ANOMALY_RULES } from '../../registry'

/** The rule's whole read: from('detachments').select('id').eq('is_main_office', true).limit(1). */
function fakeSupabase(result: { data: unknown; error: unknown } | 'throw') {
  const calls: Array<[string, ...unknown[]]> = []
  const q: Record<string, unknown> = {}
  const rec = (op: string) => (...args: unknown[]) => { calls.push([op, ...args]); return q }
  q.select = rec('select'); q.eq = rec('eq')
  q.limit = (n: number) => {
    calls.push(['limit', n])
    if (result === 'throw') return Promise.reject(new Error('network'))
    return Promise.resolve(result)
  }
  return { supabase: { from: (t: string) => { calls.push(['from', t]); return q } } as never, calls }
}
const ctx = (supabase: never) => ({ supabase, today: '2026-10-12' })

describe('noMainOfficeRule', () => {
  it('has the agreed key, label and classification', () => {
    expect([noMainOfficeRule.key, noMainOfficeRule.label, noMainOfficeRule.classification]).toEqual(['no-main-office', 'No Eaglewatch main office set', 'operations'])
  })
  it('is registered', () => {
    expect(ANOMALY_RULES).toContain(noMainOfficeRule)
  })
  it('none set gives count 1 with the owner wording and a drill to the Detachments list', async () => {
    const { supabase, calls } = fakeSupabase({ data: [], error: null })
    const res = await noMainOfficeRule.compute(ctx(supabase))
    expect(res).toEqual({
      key: 'no-main-office', label: 'No Eaglewatch main office set', classification: 'operations',
      count: 1, severity: 'warn',
      items: [{
        id: 'no-main-office', name: 'Mark the Eaglewatch main office',
        subText: 'Until one detachment is marked as the main office, SAs are not counted as on duty anywhere.',
        href: '/dashboard/admin/clients/detachments', severity: 'warn',
      }],
      drillHref: '/dashboard/admin/clients/detachments', subtitle: 'SAs count nowhere',
    })
    expect(calls).toEqual([['from', 'detachments'], ['select', 'id'], ['eq', 'is_main_office', true], ['limit', 1]])
  })
  it('a null data payload (no rows) also counts as none set', async () => {
    const { supabase } = fakeSupabase({ data: null, error: null })
    expect((await noMainOfficeRule.compute(ctx(supabase))).count).toBe(1)
  })
  it('one set gives count 0, ok, no items', async () => {
    const { supabase } = fakeSupabase({ data: [{ id: 'hq' }], error: null })
    const res = await noMainOfficeRule.compute(ctx(supabase))
    expect(res.count).toBe(0)
    expect(res.severity).toBe('ok')
    expect(res.items).toEqual([])
    expect(res.unavailable).toBeUndefined()
    expect(res.drillHref).toBe('/dashboard/admin/clients/detachments')
  })
  it('a read error gives unavailable (never a false "all clear" or a false alarm)', async () => {
    const { supabase } = fakeSupabase({ data: null, error: { message: 'boom' } })
    const res = await noMainOfficeRule.compute(ctx(supabase))
    expect(res.unavailable).toBe(true)
    expect(res.count).toBe(0)
    expect(res.items).toEqual([])
  })
  it('a rejected read also gives unavailable', async () => {
    const { supabase } = fakeSupabase('throw')
    const res = await noMainOfficeRule.compute(ctx(supabase))
    expect(res.unavailable).toBe(true)
    expect(res.count).toBe(0)
  })
})
