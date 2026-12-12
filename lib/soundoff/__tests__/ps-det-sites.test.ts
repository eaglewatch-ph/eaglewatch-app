import { describe, it, expect } from 'vitest'
import { DEFAULT_TTL_MS } from '@/lib/forms/draft-storage'
import {
  PS_DET_DRAFT_NOTE,
  PS_DET_PAUSED_MESSAGE,
  isNewInspectionPaused,
  loadOperationalPsDetachments,
} from '../ps-det-sites'

// A minimal supabase stand-in. Awaiting any builder chain resolves by table;
// every filter call is recorded so the test can pin the query shape.
function fakeSupabase(tables: Record<string, { data: unknown; error: unknown }>, calls: string[] = []) {
  return {
    from: (table: string) => {
      calls.push(`from:${table}`)
      const chain: any = new Proxy({}, {
        get: (_, prop: string) => {
          if (prop === 'then') return (res: (v: unknown) => unknown) => res(tables[table])
          if (prop === 'single') return async () => tables[table]
          return (...args: unknown[]) => { calls.push(`${prop}:${args.join(',')}`); return chain }
        },
      })
      return chain
    },
  }
}

describe('isNewInspectionPaused', () => {
  it('is paused only when the read succeeded and returned zero sites', () => {
    expect(isNewInspectionPaused({ options: [], error: false })).toBe(true)
  })
  it('is NOT paused when at least one site is operational', () => {
    expect(isNewInspectionPaused({ options: [{ id: 'd1', name: 'PS Alabang' }], error: false })).toBe(false)
  })
  it('is NOT paused when the read errored (an empty list from a failed fetch is not "none operational")', () => {
    expect(isNewInspectionPaused({ options: [], error: true })).toBe(false)
  })
})

describe('loadOperationalPsDetachments', () => {
  it('reads operational detachments of the Planet Sports client, by name', async () => {
    const calls: string[] = []
    const sb = fakeSupabase({
      clients: { data: { id: 'c-ps' }, error: null },
      detachments: { data: [{ id: 'd1', name: 'A' }], error: null },
    }, calls)
    const r = await loadOperationalPsDetachments(sb)
    expect(r).toEqual({ options: [{ id: 'd1', name: 'A' }], error: false })
    expect(calls).toContain('eq:status,operational')
    expect(calls).toContain('eq:client_id,c-ps')
    expect(calls).toContain('order:name')
  })

  it('returns zero options with error=false for a genuine empty result', async () => {
    const sb = fakeSupabase({
      clients: { data: { id: 'c-ps' }, error: null },
      detachments: { data: [], error: null },
    })
    expect(await loadOperationalPsDetachments(sb)).toEqual({ options: [], error: false })
  })

  it('flags error=true (and no options) when the detachments read fails', async () => {
    const sb = fakeSupabase({
      clients: { data: { id: 'c-ps' }, error: null },
      detachments: { data: null, error: { message: 'boom' } },
    })
    expect(await loadOperationalPsDetachments(sb)).toEqual({ options: [], error: true })
  })
})

describe('loadOperationalPsDetachments — a failed Planet Sports client lookup', () => {
  // Without the client id the detachments query would be UNSCOPED: it would offer
  // other clients' sites, or (empty) report a false "paused". So it must not run.
  it.each([
    ['the clients lookup errors', { data: null, error: { message: 'boom' } }],
    ['the clients lookup errors even with a row', { data: { id: 'c-ps' }, error: { message: 'boom' } }],
    ['there is no Planet Sports client row', { data: null, error: null }],
    ['the client row has no id', { data: {}, error: null }],
  ])('%s: error=true, no options, and the detachments query is never built', async (_label, clients) => {
    const calls: string[] = []
    const sb = fakeSupabase({
      clients,
      // would be offered (unscoped) if the fallback still existed
      detachments: { data: [{ id: 'd-other', name: 'Other client site' }], error: null },
    }, calls)
    const r = await loadOperationalPsDetachments(sb)
    expect(r).toEqual({ options: [], error: true })
    expect(calls).not.toContain('from:detachments')
    expect(isNewInspectionPaused(r)).toBe(false)
  })
})

describe('PS_DET_DRAFT_NOTE', () => {
  it('states the real draft lifetime, derived from the storage TTL', () => {
    const days = Math.round(DEFAULT_TTL_MS / (24 * 60 * 60 * 1000))
    expect(days).toBe(7)
    expect(PS_DET_DRAFT_NOTE).toBe(`A draft you saved is kept for ${days} days.`)
    expect(PS_DET_DRAFT_NOTE).not.toMatch(/will come back/)
  })
})

describe('PS_DET_PAUSED_MESSAGE', () => {
  it('says why, in plain words', () => {
    expect(PS_DET_PAUSED_MESSAGE).toMatch(/No operational Planet Sports detachments/)
    expect(PS_DET_PAUSED_MESSAGE).toMatch(/paused/)
  })
})
