// uirFacts exposes the guard's real Submit time: coalesce(filed_at, created_at). An offline-synced UIR is filed on the 3rd
// but received (created_at) on the 6th, and McDo's DATE REPORTED must say the 3rd. Synthetic data only.
import { describe, expect, it } from 'vitest'
import { createLoader } from '../load'
import { phtDateOf } from '@/lib/datetime/pht'

type Op = [string, ...unknown[]]

function fakeClient(tables: Record<string, Array<Record<string, unknown>>>) {
  const ops: Array<{ table: string; op: Op }> = []
  const client = {
    from: (table: string) => {
      const builder: any = new Proxy(
        {},
        {
          get(_t, prop: string) {
            if (prop === 'then') return (resolve: (v: unknown) => void) => resolve({ data: tables[table] ?? [], error: null, status: 200 })
            return (...args: unknown[]) => {
              ops.push({ table, op: [prop, ...args] })
              return builder
            }
          },
        },
      )
      return builder
    },
  }
  return { client, ops }
}

const uir = (id: string, over: Record<string, unknown>) => ({
  id, guard_id: null, client_id: 'client-1', store_id: null, detachment_id: null, risk_category: 'red', incident_type: 'CCTV Down',
  incident_date: '2026-11-03T04:00:00Z', when_text: null, created_at: '2026-11-06T02:00:00Z', filed_at: null,
  who_text: 'w', what_text: 'w', where_text: 'w', why_text: 'w', how_text: 'w', ...over,
})

describe('createLoader().uirFacts filing instant', () => {
  it('reads filed_at alongside created_at', async () => {
    const { client, ops } = fakeClient({ guard_uirs: [] })
    await createLoader(client as any).uirFacts(['u1'])
    const select = ops.find((o) => o.table === 'guard_uirs' && o.op[0] === 'select')?.op[1] as string
    expect(select).toMatch(/\bfiled_at\b/)
    expect(select).toMatch(/\bcreated_at\b/)
  })

  it('uses filed_at when set: an offline-synced UIR filed on the 3rd (PHT) and received on the 6th reports the 3rd', async () => {
    const { client } = fakeClient({ guard_uirs: [uir('u1', { filed_at: '2026-11-03T10:00:00Z', created_at: '2026-11-06T02:00:00Z' })] })
    const facts = (await createLoader(client as any).uirFacts(['u1'])).get('u1')!
    expect(facts.filedAtIso).toBe('2026-11-03T10:00:00Z')
    expect(phtDateOf(facts.filedAtIso)).toBe('2026-11-03')
  })

  it('franchise is true only for a post classified franchise (own post or via its store); roving-classified and unclassified posts are false', async () => {
    const { client } = fakeClient({
      guard_uirs: [uir('u-fr', { detachment_id: 'd-fr' }), uir('u-linked', { detachment_id: 'd-linked' }), uir('u-none', { detachment_id: 'd-none' }), uir('u-via-store', { store_id: 's-1' })],
      stores: [{ id: 's-1', detachment_id: 'd-fr' }],
      mcdo_detachment_recon: [
        { detachment_id: 'd-fr', classification: 'franchise' },
        { detachment_id: 'd-linked', classification: 'roving' },
      ],
    })
    const facts = await createLoader(client as any).uirFacts(['u-fr', 'u-linked', 'u-none', 'u-via-store'])
    expect(facts.get('u-fr')!.franchise).toBe(true)
    expect(facts.get('u-via-store')!.franchise).toBe(true)
    expect(facts.get('u-linked')!.franchise).toBe(false)
    expect(facts.get('u-none')!.franchise).toBe(false)
  })

  describe('roving post: the picked store, resolved as the SQL effective pick does', () => {
    const mstore = (id: string, over: Record<string, unknown> = {}) => ({
      id, detachment_id: null, store_code: id, store_name: `Store ${id}`, region: 'NORTH', pc: 'ALPHA', rgm_name: 'Pat Sample', closed_at: null, ...over,
    })

    it('a listed pick is that store, read by id even when the store is linked to another post', async () => {
      const { client } = fakeClient({
        guard_uirs: [uir('u1', { detachment_id: 'd-rov', mcdo_store_id: 'ms-a' })],
        mcdo_detachment_recon: [{ detachment_id: 'd-rov', classification: 'roving' }],
        mcdo_roving_stores: [{ detachment_id: 'd-rov', mcdo_store_id: 'ms-a' }],
        mcdo_stores: [mstore('ms-a', { detachment_id: 'd-other' })],
      })
      const f = (await createLoader(client as any).uirFacts(['u1'])).get('u1')!
      expect(f.roving).toEqual({ pickedStoreId: 'ms-a' })
      expect(f.store).toMatchObject({ storeCode: 'ms-a', storeName: 'Store ms-a' })
      expect(f.franchise).toBe(false)
    })

    it('a pick that is not on the list gives no store (never the post\'s own link), roving still set', async () => {
      // failure caught: TS sends to a store SQL treats as not picked
      const { client } = fakeClient({
        guard_uirs: [uir('u1', { detachment_id: 'd-rov', mcdo_store_id: 'ms-gone' })],
        mcdo_detachment_recon: [{ detachment_id: 'd-rov', classification: 'roving' }],
        mcdo_roving_stores: [{ detachment_id: 'd-rov', mcdo_store_id: 'ms-a' }],
        mcdo_stores: [mstore('ms-gone'), mstore('ms-a'), mstore('ms-own', { detachment_id: 'd-rov' })],
      })
      const f = (await createLoader(client as any).uirFacts(['u1'])).get('u1')!
      expect(f.store).toBeNull()
      expect(f.roving).toEqual({ pickedStoreId: null })
    })

    it('a pair listed under another post is not on this post\'s list', async () => {
      const { client } = fakeClient({
        guard_uirs: [uir('u1', { detachment_id: 'd-rov', mcdo_store_id: 'ms-a' })],
        mcdo_detachment_recon: [{ detachment_id: 'd-rov', classification: 'roving' }, { detachment_id: 'd-rov2', classification: 'roving' }],
        mcdo_roving_stores: [{ detachment_id: 'd-rov2', mcdo_store_id: 'ms-a' }],
        mcdo_stores: [mstore('ms-a')],
      })
      const f = (await createLoader(client as any).uirFacts(['u1'])).get('u1')!
      expect(f.store).toBeNull()
      expect(f.roving).toEqual({ pickedStoreId: null })
    })

    it('a roving post with no pick has no store, even when a store is linked to the post', async () => {
      const { client } = fakeClient({
        guard_uirs: [uir('u1', { detachment_id: 'd-rov', mcdo_store_id: null })],
        mcdo_detachment_recon: [{ detachment_id: 'd-rov', classification: 'roving' }],
        mcdo_stores: [mstore('ms-own', { detachment_id: 'd-rov' })],
      })
      const f = (await createLoader(client as any).uirFacts(['u1'])).get('u1')!
      expect(f.store).toBeNull()
      expect(f.roving).toEqual({ pickedStoreId: null })
    })

    it('a non-roving post with a forged pick keeps its own link and the pick is ignored', async () => {
      // failure caught: TS and SQL disagree on the effective pick; a linked non-roving post must send exactly as before
      const { client } = fakeClient({
        guard_uirs: [uir('u1', { detachment_id: 'd-linked', mcdo_store_id: 'ms-forged' })],
        mcdo_detachment_recon: [],
        mcdo_roving_stores: [{ detachment_id: 'd-linked', mcdo_store_id: 'ms-forged' }],
        mcdo_stores: [mstore('ms-own', { detachment_id: 'd-linked' }), mstore('ms-forged')],
      })
      const f = (await createLoader(client as any).uirFacts(['u1'])).get('u1')!
      expect(f.roving).toBeNull()
      expect(f.store).toMatchObject({ storeCode: 'ms-own' })
    })

    it('a site moved to another roving post: the report follows the new post (store null, roving set)', async () => {
      // failure caught: a fallback-post report still sent to the pick of the post its site left
      const { client } = fakeClient({
        guard_uirs: [uir('u1', { store_id: 's-1', detachment_id: null, mcdo_store_id: 'ms-a' })],
        stores: [{ id: 's-1', detachment_id: 'd-y' }],
        mcdo_detachment_recon: [{ detachment_id: 'd-y', classification: 'roving' }],
        mcdo_roving_stores: [{ detachment_id: 'd-x', mcdo_store_id: 'ms-a' }],
        mcdo_stores: [mstore('ms-a')],
      })
      const f = (await createLoader(client as any).uirFacts(['u1'])).get('u1')!
      expect(f.store).toBeNull()
      expect(f.roving).toEqual({ pickedStoreId: null })
    })

    it('pages the list read on the (detachment_id, mcdo_store_id) key', async () => {
      // failure caught: a page boundary inside one post dropping a listed pair
      const { client, ops } = fakeClient({
        guard_uirs: [uir('u1', { detachment_id: 'd-rov', mcdo_store_id: 'ms-a' })],
        mcdo_detachment_recon: [{ detachment_id: 'd-rov', classification: 'roving' }],
        mcdo_roving_stores: [{ detachment_id: 'd-rov', mcdo_store_id: 'ms-a' }],
        mcdo_stores: [mstore('ms-a')],
      })
      await createLoader(client as any).uirFacts(['u1'])
      const orders = ops.filter((o) => o.table === 'mcdo_roving_stores' && o.op[0] === 'order').map((o) => o.op[1])
      expect(orders).toEqual(['detachment_id', 'mcdo_store_id'])
    })
  })

  it('falls back to created_at when filed_at is NULL (rows filed before the column existed)', async () => {
    const { client } = fakeClient({ guard_uirs: [uir('u2', { filed_at: null, created_at: '2026-11-06T02:00:00Z' })] })
    const facts = (await createLoader(client as any).uirFacts(['u2'])).get('u2')!
    expect(facts.filedAtIso).toBe('2026-11-06T02:00:00Z')
    expect(phtDateOf(facts.filedAtIso)).toBe('2026-11-06')
  })
})
