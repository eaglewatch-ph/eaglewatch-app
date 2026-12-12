// Page-level isHead gating for the per-client Sound-off pages (both pages call this helper):
// the My-stores / All switch exists only for a non-admin SA who heads THIS page's client,
// ?mine=1 is honoured only then, and "My stores" is the viewer's OWN Security Assistant
// assignments (the loader's position filter), never the head union.
import { describe, it, expect, vi, beforeEach } from 'vitest'

const getHeadClientIds = vi.hoisted(() => vi.fn())
const getAccessibleDetachmentIds = vi.hoisted(() => vi.fn())
vi.mock('@/lib/sa-scope/head', () => ({ getHeadClientIds }))
vi.mock('@/lib/dtr-scope', () => ({ getAccessibleDetachmentIds }))

import { resolveSoundoffHeadView } from '../soundoff-head-view'

const clientsRead = vi.fn()
function supabase(clientId: string | null) {
  return {
    from: (table: string) => {
      clientsRead(table)
      const chain: Record<string, unknown> = {
        select: () => chain,
        eq: () => chain,
        maybeSingle: async () => ({ data: clientId ? { id: clientId } : null, error: null }),
      }
      return chain
    },
  }
}
const base = { userId: 'u1', clientName: 'McDonalds', isSA: true, isAdminTier: false, mineParam: undefined as string | undefined }

beforeEach(() => {
  getHeadClientIds.mockReset()
  getAccessibleDetachmentIds.mockReset()
  clientsRead.mockReset()
  getHeadClientIds.mockResolvedValue(['c-mcdo'])
  getAccessibleDetachmentIds.mockResolvedValue(['d-own'])
})

describe('resolveSoundoffHeadView — isHead gating', () => {
  it('SA heading this client: isHead, default view is All (mine false, no own-ids read)', async () => {
    const v = await resolveSoundoffHeadView(supabase('c-mcdo'), base)
    expect(v).toEqual({ headClients: ['c-mcdo'], isHead: true, mine: false, ownDetachmentIds: null })
    expect(getAccessibleDetachmentIds).not.toHaveBeenCalled()
  })
  it('SA heading ANOTHER client: not head (no switch), mine ignored', async () => {
    const v = await resolveSoundoffHeadView(supabase('c-ps'), { ...base, clientName: 'Planet Sports', mineParam: '1' })
    expect(v.isHead).toBe(false)
    expect(v.mine).toBe(false)
    expect(v.ownDetachmentIds).toBeNull()
  })
  it('a strict admin never asks for head clients', async () => {
    const v = await resolveSoundoffHeadView(supabase('c-mcdo'), { ...base, isAdminTier: true, mineParam: '1' })
    expect(getHeadClientIds).not.toHaveBeenCalled()
    expect(v).toEqual({ headClients: [], isHead: false, mine: false, ownDetachmentIds: null })
  })
  it('a non-SA (supervisor) never asks for head clients', async () => {
    const v = await resolveSoundoffHeadView(supabase('c-mcdo'), { ...base, isSA: false, mineParam: '1' })
    expect(getHeadClientIds).not.toHaveBeenCalled()
    expect(v.isHead).toBe(false)
  })
  it('an SA who heads nothing skips the client read entirely', async () => {
    getHeadClientIds.mockResolvedValue([])
    const v = await resolveSoundoffHeadView(supabase('c-mcdo'), { ...base, mineParam: '1' })
    expect(clientsRead).not.toHaveBeenCalled()
    expect(v).toEqual({ headClients: [], isHead: false, mine: false, ownDetachmentIds: null })
  })
  it('an unresolved client row is not head (fails to the plain view)', async () => {
    const v = await resolveSoundoffHeadView(supabase(null), base)
    expect(v.isHead).toBe(false)
  })
})

describe('resolveSoundoffHeadView — My stores', () => {
  it('?mine=1 for a head: own Security Assistant assignments only', async () => {
    const v = await resolveSoundoffHeadView(supabase('c-mcdo'), { ...base, mineParam: '1' })
    expect(v).toMatchObject({ isHead: true, mine: true, ownDetachmentIds: ['d-own'] })
    expect(getAccessibleDetachmentIds).toHaveBeenCalledWith(expect.anything(), 'u1', false, { position: 'Security Assistant' })
  })
  it('?mine=0 / any other value stays on All', async () => {
    const v = await resolveSoundoffHeadView(supabase('c-mcdo'), { ...base, mineParam: '0' })
    expect(v.mine).toBe(false)
  })
  it('a head with no own assignments gets [] (an empty My-stores list), not null (= everything)', async () => {
    getAccessibleDetachmentIds.mockResolvedValue(null)
    const v = await resolveSoundoffHeadView(supabase('c-mcdo'), { ...base, mineParam: '1' })
    expect(v.ownDetachmentIds).toEqual([])
  })
})
