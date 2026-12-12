import { describe, it, expect, vi, beforeEach } from 'vitest'

// Gate + reader mocked: this proves the ACTION layer's scope check (spec §8) — the reader is
// covered by decision-support-reader.test.ts.
type Access = { isAdmin: boolean; detachmentIds: string[] }
let access: Access
const getDetachmentSnapshot = vi.fn()
const getCoincidingRequests = vi.fn()
const getGuardDetails = vi.fn()
const isGuardInScope = vi.fn()

vi.mock('@/lib/auth', () => ({
  requireSupervisorOrAdmin: async () => access,
  assertDetachmentAccess: async (a: Access, id: string | null | undefined) => (id ? a.detachmentIds.includes(id) : false),
}))
vi.mock('../decision-support', () => ({
  getDetachmentSnapshot: (...a: unknown[]) => getDetachmentSnapshot(...a),
  getCoincidingRequests: (...a: unknown[]) => getCoincidingRequests(...a),
  getGuardDetails: (...a: unknown[]) => getGuardDetails(...a),
}))

vi.mock('../guard-scope', () => ({ isGuardInScope: (...a: unknown[]) => isGuardInScope(...a) }))

import { fetchDetachmentSnapshot, fetchCoincidingRequests, fetchGuardDetails } from '../decision-support-actions'

beforeEach(() => {
  getDetachmentSnapshot.mockReset()
  getCoincidingRequests.mockReset()
  getGuardDetails.mockReset()
  isGuardInScope.mockReset()
  access = { isAdmin: false, detachmentIds: ['SUB'] }
})

describe('fetchDetachmentSnapshot — scope', () => {
  it('a supervisor asking for a detachment outside their scope gets unavailable and the reader is NOT called', async () => {
    expect(await fetchDetachmentSnapshot('OTHER', '2026-10-12')).toEqual({ kind: 'unavailable' })
    expect(getDetachmentSnapshot).not.toHaveBeenCalled()
  })

  it('an in-scope sub whose main is out of scope reaches the reader with the viewer’s set (which answers pooled)', async () => {
    getDetachmentSnapshot.mockResolvedValue({ kind: 'pooled', mainName: 'Main HQ' })
    expect(await fetchDetachmentSnapshot('SUB', '2026-10-12')).toEqual({ kind: 'pooled', mainName: 'Main HQ' })
    expect(getDetachmentSnapshot).toHaveBeenCalledTimes(1)
    const [id, date, viewer] = getDetachmentSnapshot.mock.calls[0]
    expect([id, date]).toEqual(['SUB', '2026-10-12'])
    expect([...(viewer as Set<string>)]).toEqual(['SUB'])
  })

  it('an admin passes any id, with a null viewer set', async () => {
    access = { isAdmin: true, detachmentIds: [] }
    getDetachmentSnapshot.mockResolvedValue({ kind: 'unavailable' })
    await fetchDetachmentSnapshot('ANY', '2026-10-12')
    expect(getDetachmentSnapshot).toHaveBeenCalledWith('ANY', '2026-10-12', null)
  })
})

describe('fetchCoincidingRequests — scope', () => {
  it('out-of-scope detachment → the existing empty result and the reader is NOT called', async () => {
    expect(await fetchCoincidingRequests('OTHER', '2026-10-12', '2026-10-12', 'g1')).toEqual([])
    expect(getCoincidingRequests).not.toHaveBeenCalled()
  })

  it('in-scope detachment reads', async () => {
    getCoincidingRequests.mockResolvedValue([{ id: 'r1' }])
    expect(await fetchCoincidingRequests('SUB', '2026-10-12', '2026-10-12', 'g1')).toEqual([{ id: 'r1' }])
  })

  it('an admin passes any id', async () => {
    access = { isAdmin: true, detachmentIds: [] }
    getCoincidingRequests.mockResolvedValue([{ id: 'r2' }])
    expect(await fetchCoincidingRequests('ANY', '2026-10-12', '2026-10-12', 'g1')).toEqual([{ id: 'r2' }])
  })
})

describe('fetchGuardDetails — scope', () => {
  it('an out-of-scope guard gets null and the reader is NOT called', async () => {
    isGuardInScope.mockResolvedValue(false)
    expect(await fetchGuardDetails('g1', 'transfer' as never)).toBeNull()
    expect(isGuardInScope).toHaveBeenCalledWith('g1', ['SUB'])
    expect(getGuardDetails).not.toHaveBeenCalled()
  })
  it('an in-scope guard (including a borrowed one) reads', async () => {
    isGuardInScope.mockResolvedValue(true)
    getGuardDetails.mockResolvedValue({ fullName: 'G' })
    expect(await fetchGuardDetails('g1', 'transfer' as never)).toEqual({ fullName: 'G' })
  })
  it('an admin passes any guard without a scope read', async () => {
    access = { isAdmin: true, detachmentIds: [] }
    getGuardDetails.mockResolvedValue({ fullName: 'G' })
    expect(await fetchGuardDetails('any', 'transfer' as never)).toEqual({ fullName: 'G' })
    expect(isGuardInScope).not.toHaveBeenCalled()
  })
})
