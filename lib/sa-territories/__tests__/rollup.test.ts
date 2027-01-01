import { beforeEach, describe, expect, it, vi } from 'vitest'

// loadTerritoryRollup. Failures caught: a failed hours read rejecting the promise the page streams (the error boundary would
// take the map down with it), a failed group read hiding hours and guards, and the roll-up running on the service-role
// client (which would hand every viewer every guard's phone).

const h = vi.hoisted(() => ({
  session: { tag: 'session' },
  loadShiftRollup: vi.fn(),
  loadStoreGroups: vi.fn(),
  createAdminClient: vi.fn(),
}))

vi.mock('@/lib/supabase/server', () => ({ createClient: async () => h.session }))
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: h.createAdminClient }))
vi.mock('@/lib/store-shifts/load-shift-rollup', () => ({ loadShiftRollup: h.loadShiftRollup }))
vi.mock('@/lib/store-groups/snapshot', () => ({ loadStoreGroups: h.loadStoreGroups }))
vi.mock('../load', () => ({ logReadFailure: vi.fn(), resolveTerritoryClientId: async () => 'client-id' }))

import { loadTerritoryRollup } from '../rollup'

const ROLL = { perStore: [], dq: [], rows: [{ detachmentId: 'd1', shift: 'day' }], phonesUnavailable: false }

beforeEach(() => {
  vi.clearAllMocks()
  h.loadShiftRollup.mockResolvedValue(ROLL)
  h.loadStoreGroups.mockResolvedValue({
    branches: [{ id: 'd1', storeGroup: 2 }, { id: 'd2', storeGroup: null }],
    nameByGroup: new Map([[2, 'Alpha']]),
  })
})

describe('loadTerritoryRollup', () => {
  it('loads under the session client and labels stores with the Manpower group label', async () => {
    const res = await loadTerritoryRollup('mcdo')
    expect(h.loadShiftRollup.mock.calls[0][0]).toBe(h.session)
    expect(h.createAdminClient).not.toHaveBeenCalled()
    expect(res).toMatchObject({ ok: true, storeGroups: { d1: 'Group 2 · Alpha' }, shiftCounts: { d1: { day: 1, night: 0 } } })
  })

  it('resolves ok:false, never rejects, when the hours read fails', async () => {
    h.loadShiftRollup.mockRejectedValue(new Error('boom'))
    await expect(loadTerritoryRollup('planet_sports')).resolves.toEqual({ ok: false })
  })

  it('keeps hours and guards when only the store groups fail', async () => {
    h.loadStoreGroups.mockRejectedValue(new Error('boom'))
    await expect(loadTerritoryRollup('mcdo')).resolves.toMatchObject({ ok: true, storeGroups: null })
  })
})
