import { describe, it, expect, vi, beforeEach } from 'vitest'
vi.mock('@/lib/supabase/server', () => ({ createClient: vi.fn() }))
vi.mock('@/lib/sa-scope/head', () => ({
  getHeadClientIds: vi.fn(),
  loadHeadDetachmentIds: vi.fn(),
}))
import { getHeadClientIds, loadHeadDetachmentIds } from '@/lib/sa-scope/head'
import { getSaActionableDetachmentIds, getManpowerEditableDetachmentIds } from '@/lib/dtr-scope'

// own scope: employees → {id:'e1'}; detachment_supervisors → d-own
function ownClient(own: string[]) {
  return {
    from: (t: string) => {
      const q: Record<string, unknown> = {}
      for (const m of ['select', 'or', 'eq']) q[m] = () => q
      q.maybeSingle = () => Promise.resolve({ data: { id: 'e1' }, error: null })
      q.then = (res: (v: unknown) => unknown) => res(t === 'detachment_supervisors'
        ? { data: own.map((d) => ({ detachment_id: d })), error: null }
        : { data: [], error: null })
      q.in = () => Promise.resolve({ data: own.map((id) => ({ id })), error: null })
      return q
    },
  }
}

describe('getSaActionableDetachmentIds', () => {
  it('admin → null (unchanged)', async () => {
    expect(await getSaActionableDetachmentIds(ownClient([]) as never, 'u', true)).toBeNull()
  })
  it('own ∪ head-client detachments, deduped', async () => {
    vi.mocked(getHeadClientIds).mockResolvedValue(['ps'])
    vi.mocked(loadHeadDetachmentIds).mockResolvedValue(['d-own', 'd-peer'])
    const got = await getSaActionableDetachmentIds(ownClient(['d-own']) as never, 'u', false)
    expect([...(got ?? [])].sort()).toEqual(['d-own', 'd-peer'])
  })
  it('no head grant → exactly own (non-head reach unchanged)', async () => {
    vi.mocked(getHeadClientIds).mockResolvedValue([])
    vi.mocked(loadHeadDetachmentIds).mockResolvedValue([])
    expect(await getSaActionableDetachmentIds(ownClient(['d-own']) as never, 'u', false)).toEqual(['d-own'])
  })
})

describe('getManpowerEditableDetachmentIds', () => {
  it('a head with no ordinary assignment still gets the head client', async () => {
    vi.mocked(getHeadClientIds).mockResolvedValue(['ps'])
    // implementation must query detachments by client_id including 'ps'
    const seen: string[][] = []
    const sb = {
      from: (t: string) => {
        const q: Record<string, unknown> = {}
        for (const m of ['select', 'or', 'eq']) q[m] = () => q
        q.maybeSingle = () => Promise.resolve({ data: { id: 'e1' }, error: null })
        q.then = (res: (v: unknown) => unknown) => res({ data: [], error: null })   // no ordinary assignment
        q.in = (_c: string, v: string[]) => { if (t === 'detachments') seen.push(v); return Promise.resolve({ data: [{ id: 'd-peer' }], error: null }) }
        return q
      },
    }
    expect(await getManpowerEditableDetachmentIds(sb as never, 'u', false)).toEqual(['d-peer'])
    expect(seen[0]).toContain('ps')
  })
})

// Defence in depth: even if getHeadClientIds itself rejects, scope falls back to OWN only (never wider, never a crash).
describe('head lookup rejects → own scope only, with a [head-sa] warn', () => {
  beforeEach(() => {
    // mockClear: spyOn on an already-spied method returns the SAME spy, so calls from an earlier test would satisfy a later assertion
    vi.spyOn(console, 'warn').mockImplementation(() => {}).mockClear()
    vi.mocked(getHeadClientIds).mockRejectedValue(new Error('cookies() outside a request scope'))
    vi.mocked(loadHeadDetachmentIds).mockReset()
  })
  it('getSaActionableDetachmentIds returns exactly the own ids', async () => {
    expect(await getSaActionableDetachmentIds(ownClient(['d-own']) as never, 'u', false)).toEqual(['d-own'])
    expect(loadHeadDetachmentIds).not.toHaveBeenCalled()
    expect(console.warn).toHaveBeenCalledWith(expect.stringContaining('[head-sa]'), expect.objectContaining({ error: expect.objectContaining({ message: 'cookies() outside a request scope' }) }))
  })
  function manpowerClient(assigned: string | null) {
    return {
      from: (t: string) => {
        const q: Record<string, unknown> = {}
        for (const m of ['select', 'or', 'eq']) q[m] = () => q
        q.maybeSingle = () => Promise.resolve({ data: { id: 'e1' }, error: null })
        q.then = (res: (v: unknown) => unknown) => res({ data: assigned ? [{ detachments: { client_id: assigned } }] : [], error: null })
        q.in = () => Promise.resolve({ data: t === 'detachments' ? [{ id: 'd-ordinary' }] : [], error: null })
        return q
      },
    }
  }
  it('getManpowerEditableDetachmentIds returns the ordinary-assignment result', async () => {
    expect(await getManpowerEditableDetachmentIds(manpowerClient('c-own') as never, 'u', false)).toEqual(['d-ordinary'])
    expect(console.warn).toHaveBeenCalledWith(expect.stringContaining('[head-sa]'), expect.objectContaining({ error: expect.objectContaining({ message: 'cookies() outside a request scope' }) }))
  })
  it('getManpowerEditableDetachmentIds returns [] when there is no ordinary assignment', async () => {
    expect(await getManpowerEditableDetachmentIds(manpowerClient(null) as never, 'u', false)).toEqual([])
  })
})
