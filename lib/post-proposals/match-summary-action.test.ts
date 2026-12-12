// lib/post-proposals/match-summary-action.test.ts
import { beforeEach, describe, expect, it, vi } from 'vitest'

const { requireAdmin, requireSectionView, loadIdofMatchState, rateGate } = vi.hoisted(() => ({
  rateGate: vi.fn(),
  requireAdmin: vi.fn(),
  requireSectionView: vi.fn(),
  loadIdofMatchState: vi.fn(),
}))

vi.mock('@/lib/auth', () => ({ requireAdmin }))
vi.mock('@/lib/admin-rbac/require', () => ({ requireSectionView }))
vi.mock('@/lib/rate-limit/wrap', () => ({ gate: rateGate, rateLimitError: () => ({ error: 'rate_limit_exceeded', message: 'Too many requests — try again shortly.' }) }))
vi.mock('./match-state', () => ({ loadIdofMatchState }))

import { comparePostsToIdof } from './compare'
import { livePost, idofLine } from './test-fixtures'
import { getIdofMatchSummary } from './match-summary-action'

const VALID_ID = '11111111-1111-1111-1111-111111111111'
const TODAY = '2026-09-24'

function state(overrides: Partial<Awaited<ReturnType<typeof loadIdofMatchState>>> = {}) {
  const live = [livePost({ post_code: 'DS-1', shift_filter: 'DS' })]
  const idofs = [idofLine({ ds: 1 })]
  return {
    cmp: comparePostsToIdof(live, idofs, TODAY),
    hasPermanentPosts: true,
    hasInactivePostsOnly: false,
    idofInForce: true,
    hasIdofRows: true,
    openProposal: false,
    live,
    idofs,
    today: TODAY,
    ...overrides,
  }
}

beforeEach(() => {
  vi.clearAllMocks()
  requireAdmin.mockResolvedValue(undefined)
  requireSectionView.mockResolvedValue({ ok: true, access: { isAdmin: true, userId: 'u1' } })
  rateGate.mockResolvedValue({ allowed: true })
})

describe('getIdofMatchSummary', () => {
  it('rejects a non-admin the way requireAdmin does (throws)', async () => {
    requireAdmin.mockRejectedValue(new Error('Forbidden: admin role required'))
    await expect(getIdofMatchSummary(VALID_ID)).rejects.toThrow('Forbidden: admin role required')
    expect(loadIdofMatchState).not.toHaveBeenCalled()
  })

  it('maps a denied classification to { error }', async () => {
    requireSectionView.mockResolvedValue({ ok: false, error: 'Your classification does not have access to this section' })
    const res = await getIdofMatchSummary(VALID_ID)
    expect(res).toEqual({ error: 'Your classification does not have access to this section' })
    expect(loadIdofMatchState).not.toHaveBeenCalled()
    expect(requireAdmin).toHaveBeenCalled()
  })

  it('is rate-limited per user and stops before the DB when over the limit', async () => {
    rateGate.mockResolvedValue({ allowed: false, retryAfter: 30 })
    const res = await getIdofMatchSummary(VALID_ID)
    expect(res).toEqual({ error: 'Too many requests — try again shortly.' })
    expect(rateGate).toHaveBeenCalledWith('default_server_action', 'user:u1', expect.objectContaining({ userId: 'u1' }))
    expect(loadIdofMatchState).not.toHaveBeenCalled()
  })

  it('rejects a non-UUID detachment id without reaching the DB', async () => {
    const res = await getIdofMatchSummary('not-a-uuid')
    expect(res).toEqual({ error: 'Invalid detachment' })
    expect(loadIdofMatchState).not.toHaveBeenCalled()
  })

  it('maps a failed load to a generic error and logs it', async () => {
    const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      loadIdofMatchState.mockRejectedValue(new Error('loadIdofMatchState: could not read posts'))
      const res = await getIdofMatchSummary(VALID_ID)
      expect(res).toEqual({ error: 'Could not load the IDOF comparison' })
      expect(consoleErrorSpy).toHaveBeenCalledWith(
        '[getIdofMatchSummary] failed to load match state', { detachmentId: VALID_ID, error: expect.any(Error) },
      )
    } finally {
      consoleErrorSpy.mockRestore()
    }
  })

  it('maps the happy path fields, including a mismatch', async () => {
    const live = [livePost({ post_code: 'DS-1', shift_filter: 'DS' }), livePost({ post_code: 'DS-2', shift_filter: 'DS' })]
    const idofs = [idofLine({ ds: 1 })]
    loadIdofMatchState.mockResolvedValue(state({
      cmp: comparePostsToIdof(live, idofs, TODAY),
      live, idofs, openProposal: true,
    }))
    const res = await getIdofMatchSummary(VALID_ID)
    expect(res).toEqual({
      ok: true,
      data: {
        mismatch: true,
        DS: '+1 every day',
        NS: '✓',
        hasPosts: true,
        inactiveOnly: false,
        idofInForce: true,
        openProposal: true,
      },
    })
    expect(loadIdofMatchState).toHaveBeenCalledWith(VALID_ID)
  })

  it('maps the happy path fields when posts match', async () => {
    loadIdofMatchState.mockResolvedValue(state())
    const res = await getIdofMatchSummary(VALID_ID)
    expect(res).toEqual({
      ok: true,
      data: {
        mismatch: false,
        DS: '✓',
        NS: '✓',
        hasPosts: true,
        inactiveOnly: false,
        idofInForce: true,
        openProposal: false,
      },
    })
  })

  it('carries hasPosts: false through from hasPermanentPosts', async () => {
    loadIdofMatchState.mockResolvedValue(state({ hasPermanentPosts: false }))
    const res = await getIdofMatchSummary(VALID_ID)
    expect(res).toEqual({ ok: true, data: expect.objectContaining({ hasPosts: false }) })
  })

  it('carries inactiveOnly: true through from hasInactivePostsOnly', async () => {
    loadIdofMatchState.mockResolvedValue(state({ hasPermanentPosts: false, hasInactivePostsOnly: true }))
    const res = await getIdofMatchSummary(VALID_ID)
    expect(res).toEqual({ ok: true, data: expect.objectContaining({ hasPosts: false, inactiveOnly: true }) })
  })
})
