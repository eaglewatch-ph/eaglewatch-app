import { describe, it, expect, vi, afterEach } from 'vitest'
import { loadCompaniesWithoutClientId } from '../companies-without-client-id'

// Fake the one query the loader makes: clients with a null client_number, paged by fetchAllRows.
function fakeSb(rows: Array<{ id: string; name: string }> | null, error: unknown = null) {
  const calls: Array<[string, ...unknown[]]> = []
  const q: Record<string, unknown> = {}
  q.select = (c: string) => { calls.push(['select', c]); return q }
  q.is = (c: string, v: unknown) => { calls.push(['is', c, v]); return q }
  q.order = (c: string) => { calls.push(['order', c]); return q }
  q.range = () => Promise.resolve({ data: rows, error })
  return { sb: { from: (t: string) => { calls.push(['from', t]); return q } }, calls }
}

afterEach(() => vi.restoreAllMocks())

describe('loadCompaniesWithoutClientId', () => {
  it('counts only companies with an active site, and samples the first 5 names A→Z', async () => {
    const names = ['Zulu', 'Alpha', 'Echo', 'Bravo', 'Delta', 'Charlie', 'Foxtrot']
    const rows = [...names.map((n, i) => ({ id: `c${i}`, name: n })), { id: 'idle', name: 'Aardvark (no sites)' }]
    const active = new Set(names.map((_, i) => `c${i}`))
    const { sb, calls } = fakeSb(rows)
    const out = await loadCompaniesWithoutClientId(sb as never, active)
    expect(out).toEqual({ count: 7, sample: ['Alpha', 'Bravo', 'Charlie', 'Delta', 'Echo'] })
    expect(calls).toContainEqual(['from', 'clients'])
    expect(calls).toContainEqual(['is', 'client_number', null])
  })

  it('returns count 0 when every active company has an ID', async () => {
    const { sb } = fakeSb([{ id: 'idle', name: 'No sites' }])
    expect(await loadCompaniesWithoutClientId(sb as never, new Set(['other']))).toEqual({ count: 0, sample: [] })
  })

  it('logs a constant message and returns null (unknown) when the read fails', async () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const { sb } = fakeSb(null, { message: 'boom' })
    expect(await loadCompaniesWithoutClientId(sb as never, new Set(['c1']))).toBeNull()
    expect(spy).toHaveBeenCalledTimes(1)
    expect(spy.mock.calls[0][0]).toBe('[data-completeness-digest] companies without Client ID read failed')
    expect(spy.mock.calls[0][1]).toHaveProperty('error')
  })
})
