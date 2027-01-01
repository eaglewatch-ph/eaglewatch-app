import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

// The failures caught: a lost database read reported as a fact ("no home coordinates", "0 of 0 addresses"), an empty
// answer for a lost sites read, and the database's or the Routes service's own error text put on the user's screen.
const m = vi.hoisted(() => ({
  createAdminClient: vi.fn(),
  createClient: vi.fn(),
  loadFitSitesForGuard: vi.fn(),
  computeRoute: vi.fn(),
  geocodeEmployees: vi.fn(),
}))
vi.mock('@/lib/admin-rbac/require', () => ({ requireAdminSectionEdit: vi.fn(async () => ({ ok: true })) }))
vi.mock('@/lib/auth', () => ({ requireUser: vi.fn(async () => ({ id: 'u1' })) }))
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: m.createAdminClient, createAdminClientAs: () => ({}) }))
vi.mock('@/lib/supabase/server', () => ({ createClient: m.createClient }))
vi.mock('@/lib/fit/data', () => ({ loadFitSitesForGuard: m.loadFitSitesForGuard }))
vi.mock('@/lib/geo/routes', () => ({ computeRoute: m.computeRoute }))
vi.mock('@/lib/geo/geocode-employee', () => ({ employeeAddressQuery: () => null, geocodeEmployees: m.geocodeEmployees }))
vi.mock('@/lib/rate-limit/wrap', () => ({ gate: vi.fn(async () => ({ allowed: true })), rateLimitError: () => ({ message: 'rate limited' }) }))
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))

import { suggestBetterPlacements, roadCheckTopPlacements } from '../actions'
import { geocodeAssignablePool, saveFitWeights } from '../settings/actions'
import { parseFitWeights } from '@/lib/fit/weights'

const LOST = { data: null, error: { code: '57014', message: 'canceling statement due to statement timeout' } }

/** A service-role client whose every read of `table` answers with `reads[table]`. */
function admin(reads: Record<string, { data: unknown; error: unknown }>) {
  return {
    from: (table: string) => {
      const answer = () => reads[table] ?? { data: null, error: null }
      const b: Record<string, unknown> = {}
      for (const name of ['select', 'eq', 'in', 'not', 'is', 'order', 'limit']) b[name] = () => b
      b.maybeSingle = async () => answer()
      b.upsert = async () => ({ error: null })
      b.then = (resolve: (r: unknown) => unknown) => resolve(answer())
      return b
    },
  }
}
const GUARD_ID = '00000000-0000-4000-8000-000000000001'
const guard = { data: { id: GUARD_ID, latitude: 14.6, longitude: 121, geocode_precision: 'rooftop' }, error: null }
const site = { data: [{ id: 'd1', latitude: 14.5, longitude: 121.1 }], error: null }

let logged: ReturnType<typeof vi.spyOn>
beforeEach(() => {
  vi.clearAllMocks()
  logged = vi.spyOn(console, 'error').mockImplementation(() => {})
})
afterEach(() => { logged.mockRestore() })

describe('Guard Fit actions when a read is lost', () => {
  it('road check: a lost guard read says it could not be loaded, not that the guard has no coordinates', async () => {
    m.createAdminClient.mockReturnValue(admin({ employees: LOST }))
    const res = await roadCheckTopPlacements(GUARD_ID, ['d1'])
    expect(res).toEqual({ ok: false, error: "Couldn't load that guard's record. Try again." })
    expect(logged).toHaveBeenCalledWith(expect.stringContaining('[guard-fit]'), { guardId: GUARD_ID, error: LOST.error })
  })

  it('road check: a lost sites read says so instead of answering with no routes', async () => {
    m.createAdminClient.mockReturnValue(admin({ employees: guard, detachments: LOST }))
    const res = await roadCheckTopPlacements(GUARD_ID, ['d1'])
    expect(res).toEqual({ ok: false, error: "Couldn't load the sites to check. Try again." })
  })

  it("road check: the Routes service's own text stays in the log", async () => {
    m.createAdminClient.mockReturnValue(admin({ employees: guard, detachments: site }))
    m.computeRoute.mockResolvedValue({ status: 'error', reason: 'HTTP 403 Forbidden' })
    const res = await roadCheckTopPlacements(GUARD_ID, ['d1'])
    expect(res).toEqual({ ok: false, error: "Road travel couldn't be checked. Try again." })
    const [message, detail] = logged.mock.calls.at(-1) as [string, { error: Error }]
    expect(message).toContain('[guard-fit]')
    expect(detail.error.message).toBe('HTTP 403 Forbidden')
  })

  it('suggestions: a lost read comes back as fixed text, with the reason in the log', async () => {
    m.createAdminClient.mockReturnValue(admin({}))
    const lost = new Error('fit guard read: timeout')
    m.loadFitSitesForGuard.mockRejectedValue(lost)
    await expect(suggestBetterPlacements({ guardId: GUARD_ID })).resolves.toEqual({ error: "Couldn't load the site suggestions. Try again." })
    expect(logged).toHaveBeenCalledWith(expect.stringContaining('[guard-fit]'), { guardId: GUARD_ID, error: lost })
  })

  // The id is whatever the caller posted, and a bad one is what makes the read fail: a typed name must not reach the log.
  it('logs no caller text as the guard id', async () => {
    m.createAdminClient.mockReturnValue(admin({ employees: LOST }))
    await roadCheckTopPlacements('Demoname', ['d1'])
    expect(logged).toHaveBeenLastCalledWith(expect.stringContaining('[guard-fit]'), { guardId: 'invalid-id', error: LOST.error })
    const lost = new Error('fit guard read: invalid input')
    m.loadFitSitesForGuard.mockRejectedValue(lost)
    await suggestBetterPlacements({ guardId: 'Demoname' })
    expect(logged).toHaveBeenLastCalledWith(expect.stringContaining('[guard-fit]'), { guardId: 'invalid-id', error: lost })
  })

  it('address look-up: a lost guard list is not "nothing left to look up"', async () => {
    m.createAdminClient.mockReturnValue(admin({ employees: LOST }))
    await expect(geocodeAssignablePool()).resolves.toEqual({ error: "Couldn't load the guard list. Try again." })
    expect(m.geocodeEmployees).not.toHaveBeenCalled()
  })

  it("weights: the database's own text stays in the log when a save is refused", async () => {
    const refused = { code: '42501', message: 'new row violates row-level security policy for table "app_settings"' }
    m.createClient.mockResolvedValue({ from: () => ({ upsert: async () => ({ error: refused }) }) })
    await expect(saveFitWeights(parseFitWeights(null))).resolves.toEqual({ error: "Couldn't save the weights. Try again." })
    expect(logged).toHaveBeenCalledWith(expect.stringContaining('[guard-fit]'), { error: refused })
  })
})
