import { describe, it, expect, vi, beforeEach } from 'vitest'

vi.mock('@/lib/supabase/server', () => ({ createClient: vi.fn() })) // dtr-scope imports it (next/headers)
const getSaActionableDetachmentIds = vi.hoisted(() => vi.fn())
vi.mock('@/lib/dtr-scope', () => ({ getSaActionableDetachmentIds }))

import { canViewDutyPattern } from './duty-pattern-access'

type Reply = { data: unknown; error: unknown }
// Session client stand-in: row-scoped RLS is simulated by the scripted replies (a hidden row = empty array).
function fakeSession(replies: Partial<Record<'dtr_entries' | 'guard_soundoffs', Reply>>) {
  const reads: string[] = []
  return {
    reads,
    client: {
      from: (table: string) => {
        reads.push(table)
        const chain: Record<string, unknown> = {}
        for (const m of ['select', 'eq', 'is', 'limit']) chain[m] = () => chain
        chain.then = (ok: (v: unknown) => unknown) =>
          Promise.resolve(replies[table as 'dtr_entries'] ?? { data: [], error: null }).then(ok)
        return chain
      },
    },
  }
}
const none = { data: [], error: null }
const one = { data: [{ id: 'r1' }], error: null }
const args = (roles: string[], detachmentId: string | null) =>
  ({ userId: 'u1', roles, guardId: 'g1', guardDetachmentId: detachmentId })

beforeEach(() => { getSaActionableDetachmentIds.mockReset(); getSaActionableDetachmentIds.mockResolvedValue(['dA']) })

describe('canViewDutyPattern', () => {
  it('the admin tier is always allowed, with no scope lookup and no probe', async () => {
    const s = fakeSession({})
    for (const roles of [['admin'], ['super_admin'], ['department_manager']]) {
      expect(await canViewDutyPattern(s.client, args(roles, 'dX'))).toBe(true)
    }
    expect(getSaActionableDetachmentIds).not.toHaveBeenCalled()
    expect(s.reads).toEqual([])
  })

  it('supervisor is NOT admin: a guard homed outside their scope with no visible rows is refused', async () => {
    const s = fakeSession({ dtr_entries: none, guard_soundoffs: none })
    expect(await canViewDutyPattern(s.client, args(['guard', 'supervisor'], 'dB'))).toBe(false)
    expect(s.reads).toEqual(['dtr_entries', 'guard_soundoffs'])
  })

  it("a guard homed in the viewer's scope is allowed without a row probe (SA with alias / head scope included in the list)", async () => {
    const s = fakeSession({})
    expect(await canViewDutyPattern(s.client, args(['guard', 'supervisor', 'sa'], 'dA'))).toBe(true)
    expect(getSaActionableDetachmentIds).toHaveBeenCalledWith(s.client, 'u1', false)
    expect(s.reads).toEqual([])
  })

  it('a borrowed guard homed elsewhere is allowed when RLS shows the viewer a DTR row', async () => {
    expect(await canViewDutyPattern(fakeSession({ dtr_entries: one }).client, args(['supervisor'], 'dB'))).toBe(true)
  })

  it('...or a sound-off row', async () => {
    expect(await canViewDutyPattern(fakeSession({ dtr_entries: none, guard_soundoffs: one }).client, args(['supervisor'], null))).toBe(true)
  })

  it('a failed probe fails closed', async () => {
    const boom = { data: null, error: { message: 'boom' } }
    expect(await canViewDutyPattern(fakeSession({ dtr_entries: boom, guard_soundoffs: boom }).client, args(['supervisor'], 'dB'))).toBe(false)
  })

  it('a viewer with no staff role is refused', async () => {
    expect(await canViewDutyPattern(fakeSession({ dtr_entries: one }).client, args(['guard'], 'dA'))).toBe(false)
  })

  it('a null home detachment never matches the scope list', async () => {
    getSaActionableDetachmentIds.mockResolvedValue([])
    expect(await canViewDutyPattern(fakeSession({}).client, args(['supervisor'], null))).toBe(false)
  })
})
