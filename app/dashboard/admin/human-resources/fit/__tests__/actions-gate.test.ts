import { describe, it, expect, vi, beforeEach } from 'vitest'

// The Placement Finder / Guard Fit server actions are ADMIN ONLY, and this is
// the control on that.
//
// Why it needs a control at all. `suggestBetterPlacements` used to be gated
// `requireSupervisorOrAdmin()` + `requireSectionEdit('human-resources')`, which
// LOOKS like two checks but is one: requireSectionEdit deliberately returns
// `{ ok: true }` for every non-admin, because most sections' actions are
// authorized by their own role check. So the pair admitted any supervisor or SA
// session to an endpoint that returns a guard's home coordinates (as `origin`),
// 60 sites' coordinates each with a full-precision `distanceKm` from that home,
// and fit_guard_signals' IAS penalties, violation counts and training figures.
//
// Server actions are directly POSTable, so "no supervisor UI links to it" is
// not a gate. The assertions below pin the gate itself: the wrong pair of
// helpers cannot be reintroduced without this file going red.

const { requireAdminSectionEdit, requireSectionEdit, requireSupervisorOrAdmin } = vi.hoisted(() => ({
  requireAdminSectionEdit: vi.fn(),
  requireSectionEdit: vi.fn(),
  requireSupervisorOrAdmin: vi.fn(),
}))
const { createAdminClient } = vi.hoisted(() => ({ createAdminClient: vi.fn() }))
const { loadFitSitesForGuard } = vi.hoisted(() => ({ loadFitSitesForGuard: vi.fn() }))

vi.mock('@/lib/admin-rbac/require', () => ({
  requireAdminSectionEdit,
  requireSectionEdit,
  requireAdminSection: vi.fn(),
  requireSuperAdmin: vi.fn(),
  requireSettingsEdit: vi.fn(),
}))
vi.mock('@/lib/auth', () => ({ requireSupervisorOrAdmin, requireUser: vi.fn() }))
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient, hasAdminClient: () => true }))
vi.mock('@/lib/fit/data', () => ({ loadFitSitesForGuard }))
vi.mock('@/lib/rate-limit/wrap', () => ({
  gate: vi.fn(async () => ({ allowed: true })),
  rateLimitError: () => ({ message: 'rate limited' }),
}))

const DENIED = { ok: false as const, error: 'Only admins can do that' }
const ADMITTED = { ok: true as const, access: { isAdmin: true } }

beforeEach(() => {
  vi.clearAllMocks()
})

describe('the Guard Fit server actions are gated on ADMIN, not supervisor', () => {
  it('suggestBetterPlacements refuses a non-admin and never loads the fit view', async () => {
    requireAdminSectionEdit.mockResolvedValue(DENIED)

    const { suggestBetterPlacements } = await import('../actions')
    const res = await suggestBetterPlacements({ guardId: 'g1' })

    expect(res).toEqual({ error: DENIED.error })
    expect(requireAdminSectionEdit).toHaveBeenCalledWith('human-resources', 'run placement suggestions')
    // The payload is the exposure, so the refusal has to happen before it is built.
    expect(loadFitSitesForGuard).not.toHaveBeenCalled()
  })

  it('suggestBetterPlacements returns the view once the admin gate passes', async () => {
    // Positive control. Without it, the assertion above is equally satisfied by
    // an action that refuses everybody — including the admins who use the page.
    requireAdminSectionEdit.mockResolvedValue(ADMITTED)
    createAdminClient.mockReturnValue({
      from: () => ({ select: () => ({ eq: () => ({ maybeSingle: async () => ({ data: null }) }) }) }),
    })
    const view = { inputs: {}, origin: { lat: 1, lng: 2 }, sites: [], searchedGuardYears: null }
    loadFitSitesForGuard.mockResolvedValue(view)

    const { suggestBetterPlacements } = await import('../actions')
    const res = await suggestBetterPlacements({ guardId: 'g1' })

    expect(res).toEqual({ ok: true, view })
    expect(loadFitSitesForGuard).toHaveBeenCalledTimes(1)
  })

  it('suggestBetterPlacements answers with fixed text when the sites cannot be loaded', async () => {
    requireAdminSectionEdit.mockResolvedValue(ADMITTED)
    createAdminClient.mockReturnValue({
      from: () => ({ select: () => ({ eq: () => ({ maybeSingle: async () => ({ data: null }) }) }) }),
    })
    loadFitSitesForGuard.mockRejectedValue(new Error('read timed out'))
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})

    const { suggestBetterPlacements } = await import('../actions')
    await expect(suggestBetterPlacements({ guardId: 'g1' }))
      .resolves.toEqual({ error: "Couldn't load the site suggestions. Try again." })
    spy.mockRestore()
  })

  it('roadCheckTopPlacements refuses a non-admin before reading home coordinates', async () => {
    requireAdminSectionEdit.mockResolvedValue(DENIED)

    const { roadCheckTopPlacements } = await import('../actions')
    const res = await roadCheckTopPlacements('g1', ['d1'])

    expect(res).toEqual({ ok: false, error: DENIED.error })
    expect(requireAdminSectionEdit).toHaveBeenCalledWith('human-resources', 'road-check placements')
    expect(createAdminClient).not.toHaveBeenCalled()
  })

  it('roadCheckTopPlacements reaches the service-role read once the admin gate passes', async () => {
    // Positive control for the negative assertion above.
    requireAdminSectionEdit.mockResolvedValue(ADMITTED)
    createAdminClient.mockReturnValue({
      from: () => ({
        select: () => ({ eq: () => ({ maybeSingle: async () => ({ data: null }) }) }),
      }),
    })

    const { roadCheckTopPlacements } = await import('../actions')
    const res = await roadCheckTopPlacements('g1', ['d1'])

    expect(createAdminClient).toHaveBeenCalled()
    // No guard row came back, so it stops there — the point is that it got past
    // the gate at all.
    expect(res).toEqual({ ok: false, error: 'That guard has no home coordinates.' })
  })

  it('neither action uses the two helpers that let a supervisor through', async () => {
    // The specific regression: requireSectionEdit() alone (or paired with
    // requireSupervisorOrAdmin()) admits every non-admin. Asserting the wrong
    // helpers are never CALLED is what makes reintroducing that pair fail here,
    // rather than only the message text changing.
    requireAdminSectionEdit.mockResolvedValue(ADMITTED)
    loadFitSitesForGuard.mockResolvedValue(null)
    createAdminClient.mockReturnValue({
      from: () => ({ select: () => ({ eq: () => ({ maybeSingle: async () => ({ data: null }) }) }) }),
    })

    const { suggestBetterPlacements, roadCheckTopPlacements } = await import('../actions')
    await suggestBetterPlacements({ guardId: 'g1' })
    await roadCheckTopPlacements('g1', ['d1'])

    expect(requireSectionEdit).not.toHaveBeenCalled()
    expect(requireSupervisorOrAdmin).not.toHaveBeenCalled()
  })
})
