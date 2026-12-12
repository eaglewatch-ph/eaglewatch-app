// The pick screens' option loader: which reports get a store picker, and what counts as the report's current pick. Synthetic data only.
// The effective-pick rule mirrors the SQL (`mcdo_effective_pick`): the stored pick counts only while the post is roving AND the pair is listed.
import { describe, expect, it } from 'vitest'
import { loadRovingOptions, savePicksCore } from '../roving-pick'

function fakeClient(tables: Record<string, Array<Record<string, unknown>>>) {
  return {
    from: (table: string) => {
      const builder: any = new Proxy({}, {
        get(_t, prop: string) {
          if (prop === 'then') return (resolve: (v: unknown) => void) => resolve({ data: tables[table] ?? [], error: null, status: 200 })
          return () => builder
        },
      })
      return builder
    },
  }
}

const tables = {
  stores: [{ id: 'site-1', detachment_id: 'post-r' }],
  mcdo_detachment_recon: [
    { detachment_id: 'post-r', classification: 'roving' },
    { detachment_id: 'post-n', classification: 'non_store' },
  ],
  mcdo_roving_stores: [
    { detachment_id: 'post-r', mcdo_store_id: 'm-b' },
    { detachment_id: 'post-r', mcdo_store_id: 'm-a' },
    { detachment_id: 'post-r', mcdo_store_id: 'm-closed' },
  ],
  mcdo_stores: [
    { id: 'm-a', store_code: '0100', store_name: 'Alpha', closed_at: null },
    { id: 'm-b', store_code: '0200', store_name: 'Beta', closed_at: null },
    { id: 'm-closed', store_code: '0300', store_name: 'Gamma', closed_at: '2026-10-01T00:00:00Z' },
  ],
}

describe('loadRovingOptions', () => {
  it('only reports on a roving post get a picker; the post comes from the site when the report has none', async () => {
    // failure caught: a picker on every report, or none on a report filed from a site of a roving post
    const m = await loadRovingOptions(fakeClient(tables), [
      { id: 'u-direct', detachment_id: 'post-r', store_id: null, mcdo_store_id: null },
      { id: 'u-site', detachment_id: null, store_id: 'site-1', mcdo_store_id: null },
      { id: 'u-other', detachment_id: 'post-n', store_id: null, mcdo_store_id: null },
    ])
    expect([...m.keys()].sort()).toEqual(['u-direct', 'u-site'])
    expect(m.get('u-site')!.postId).toBe('post-r')
  })

  it('offers the listed open stores in code order; a closed store is offered only while it is the pick', async () => {
    // failure caught: a report being sent to a closed store, or the select hiding the store it is currently picked to
    const m = await loadRovingOptions(fakeClient(tables), [
      { id: 'u1', detachment_id: 'post-r', store_id: null, mcdo_store_id: null },
      { id: 'u2', detachment_id: 'post-r', store_id: null, mcdo_store_id: 'm-closed' },
    ])
    expect(m.get('u1')!.options.map((o) => o.id)).toEqual(['m-a', 'm-b'])
    expect(m.get('u2')!.options.map((o) => o.id)).toEqual(['m-a', 'm-b', 'm-closed'])
    expect(m.get('u2')!.picked).toBe('m-closed')
  })

  it('a stored pick whose store left the list reads as not picked, but stays the value to compare against', async () => {
    // failure caught: the SA's re-pick refused as stale forever (expected null vs the raw stored value) or shown a store the sender ignores
    const m = await loadRovingOptions(fakeClient(tables), [{ id: 'u1', detachment_id: 'post-r', store_id: null, mcdo_store_id: 'm-removed' }])
    expect(m.get('u1')).toMatchObject({ picked: null, stored: 'm-removed' })
  })
})

describe('savePicksCore', () => {
  const admin = (answers: Record<string, string | { error: { code: string } }>) => ({
    rpc: async (_fn: string, a: { p_uir_id: string }) => {
      const v = answers[a.p_uir_id] ?? 'ok'
      return typeof v === 'string' ? { data: v, error: null } : { data: null, error: v.error }
    },
  })

  it('maps every RPC answer to one outcome; an unknown answer is a failure, never a save', async () => {
    // failure caught: an unexpected answer counted as saved, so a report that was not changed leaves the Held list
    const r = await savePicksCore(admin({ a: 'ok', b: 'missing', c: 'locked', d: 'something_new', e: { error: { code: '57014' } } }), 'actor',
      ['a', 'b', 'c', 'd', 'e'].map((uirId) => ({ uirId, expected: null, storeId: 's' })))
    expect(r.outcomes.map((o) => o.outcome)).toEqual(['saved', 'stale', 'refused', 'failed', 'failed'])
    expect(r).toMatchObject({ saved: 1, stale: 1, refused: 1, failed: 2 })
  })
})
