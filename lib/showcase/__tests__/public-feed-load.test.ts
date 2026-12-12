import { beforeEach, describe, expect, it, vi } from 'vitest'

// A fake admin client whose three first-wave reads (geocoded sites, consented clients, ALL active detachments)
// each resolve to a configurable { data, error }.
const state = vi.hoisted(() => ({
  sites: { data: [] as unknown[], error: null as unknown },
  clients: { data: [] as unknown[], error: null as unknown },
  active: { data: [] as unknown[], error: null as unknown },
}))
vi.mock('@/lib/supabase/admin', () => ({
  createAdminClient: () => ({
    from(table: string) {
      const q: Record<string, unknown> = {}
      for (const m of ['select', 'in', 'not', 'eq', 'order']) q[m] = () => q
      // the sites read and the all-active read both hit `detachments`; the all-active one is the 2nd call
      const key = table === 'clients' ? 'clients' : (state as { n?: number }).n === undefined ? 'sites' : 'active'
      if (table === 'detachments') (state as { n?: number }).n = ((state as { n?: number }).n ?? 0) + 1
      q.then = (resolve: (v: unknown) => unknown) => resolve(state[key as 'sites' | 'clients' | 'active'])
      return q
    },
  }),
}))
vi.mock('@/lib/datetime/request-now', () => ({ getRequestTodayPHT: () => '2026-10-14' }))

import { loadPublicShowcaseData } from '../public-feed'

beforeEach(() => {
  ;(state as { n?: number }).n = undefined
  state.sites = { data: [], error: null }
  state.clients = { data: [], error: null }
  state.active = { data: [], error: null }
  vi.spyOn(console, 'error').mockImplementation(() => {})
})

describe('loadPublicShowcaseData — failed reads', () => {
  it('a failed ALL-ACTIVE detachments read fails the figure (route 503) instead of publishing "0 guards deployed"', async () => {
    state.active = { data: null as never, error: { message: 'boom' } }
    await expect(loadPublicShowcaseData()).rejects.toThrow('[public-feed] active detachments fetch failed')
    // constant first argument, the error in the object
    expect(console.error).toHaveBeenCalledWith('[public-feed] active detachment ids fetch failed', expect.objectContaining({ error: { message: 'boom' } }))
  })

  it('a failed consented-clients read stays cosmetic (the map still renders)', async () => {
    state.clients = { data: null as never, error: { message: 'boom' } }
    await expect(loadPublicShowcaseData()).resolves.toBeTruthy()
  })
})
