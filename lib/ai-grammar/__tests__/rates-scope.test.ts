// resolveRatesScope + the two coaching-audience hints, and the matrix split between the review gates (EDIT axis,
// reviewers only) and the rates gates (VIEW axis, staff + reports-admin).
import { describe, it, expect, vi, beforeEach } from 'vitest'

const getGrammarModes = vi.hoisted(() => vi.fn())
const getAdminAccess = vi.hoisted(() => vi.fn())
const requireSaOrAdmin = vi.hoisted(() => vi.fn())
const hasAdminClient = vi.hoisted(() => vi.fn())
const assertActiveAccount = vi.hoisted(() => vi.fn())

vi.mock('@/lib/ai-grammar/settings', () => ({ getGrammarModes, grammarConfigured: () => true }))
// Real pure predicates (canViewSection / canEditSection) and the REAL require.ts on top; only the DB read is faked.
vi.mock('@/lib/admin-rbac/access', async (orig) => ({ ...(await orig<typeof import('@/lib/admin-rbac/access')>()), getAdminAccess }))
vi.mock('@/lib/auth', () => ({ requireSaOrAdmin, assertSaUirAccess: () => true }))
// The matrix test also drives getGrammarPendingCounts; none of these are reached on its deny path.
vi.mock('@/lib/ai-grammar/active', () => ({ assertActiveAccount }))
vi.mock('@/lib/rate-limit/wrap', () => ({ gate: vi.fn(), rateLimitError: vi.fn() }))
vi.mock('@/lib/reports/edit-gates', () => ({ assertCanEditCi: vi.fn(), assertCanEditUir: vi.fn() }))
vi.mock('@/lib/supabase/admin', () => ({ hasAdminClient, createAdminClient: () => ({}) }))
vi.mock('@/lib/supabase/server', () => ({ createClient: async () => { throw new Error('must not be reached') } }))
vi.mock('@/lib/audit-log', () => ({ logAuditEvent: vi.fn(), AUDIT_ACTIONS: { ai_grammar: {} } }))
vi.mock('@/lib/ai-grammar/store', () => ({ fetchFieldFacts: vi.fn(), findApplyOp: vi.fn(), callApply: vi.fn(), callReject: vi.fn(), readHistory: vi.fn() }))

import { resolveRatesScope, uirCoachingAudience, ciRatesAudience, isDenial } from '../rates-scope'
import { reviewHint } from '../review-hint'
import { getGrammarPendingCounts } from '../../../app/dashboard/reports/securityassistant/_shared/ai-grammar-actions'

const MODES = { ci_review: 'on', uir_review: 'on', ci_filing: 'off', uir_filing: 'off', ias_filing: 'off', inspection_filing: 'off', dar_filing: 'off' }
const ADMIN = { userId: 'u1', isAdmin: true, storeIds: [], detachmentIds: [] }
const SA = (o: object = {}) => ({ userId: 'u2', isAdmin: false, storeIds: ['s1', 's2'], detachmentIds: ['d1'], ...o })
const redirectErr = () => Object.assign(new Error('NEXT_REDIRECT'), { digest: 'NEXT_REDIRECT;replace;/login;307;' })
const forbidden = () => new Error('Forbidden: SA or admin role required')
/** An admin AdminAccess; `restrictions` are "classification:section:action" strings. */
const adminAccess = (restrictions: string[] = [], o: object = {}) => ({
  userId: 'u1', roles: ['admin'], isSuperAdmin: false, isDepartmentManager: false, isAdmin: true, isActive: true,
  classifications: ['operations'], managerClassifications: [], restrictions: new Set(restrictions), ...o,
})

beforeEach(() => {
  vi.clearAllMocks()
  getGrammarModes.mockResolvedValue(MODES)
  getAdminAccess.mockResolvedValue(adminAccess())
  requireSaOrAdmin.mockResolvedValue(ADMIN)
  hasAdminClient.mockReturnValue(true)
  assertActiveAccount.mockResolvedValue({ ok: true, userId: 'u1' })
})

describe('resolveRatesScope', () => {
  it('an admin sees every guard: (null, null)', async () => {
    expect(await resolveRatesScope()).toEqual({ kind: 'ok', storeIds: null, detachmentIds: null })
  })
  it('an SA with stores gets the concrete arrays', async () => {
    requireSaOrAdmin.mockResolvedValue(SA())
    getAdminAccess.mockResolvedValue({ ...adminAccess(), isAdmin: false })
    expect(await resolveRatesScope()).toEqual({ kind: 'ok', storeIds: ['s1', 's2'], detachmentIds: ['d1'] })
  })
  it('an SA with an empty scope on both axes is denied (fail closed)', async () => {
    requireSaOrAdmin.mockResolvedValue(SA({ storeIds: [], detachmentIds: [] }))
    getAdminAccess.mockResolvedValue({ ...adminAccess(), isAdmin: false })
    expect(await resolveRatesScope()).toEqual({ kind: 'deny' })
  })
  it('an SA whose scope fields are missing is denied, not sent as null (null means ALL guards)', async () => {
    requireSaOrAdmin.mockResolvedValue({ userId: 'u2', isAdmin: false })
    getAdminAccess.mockResolvedValue({ ...adminAccess(), isAdmin: false })
    expect(await resolveRatesScope()).toEqual({ kind: 'deny' })
  })
  it('a supervisor (requireSaOrAdmin throws Forbidden) is denied', async () => {
    requireSaOrAdmin.mockRejectedValue(forbidden())
    expect(await resolveRatesScope()).toEqual({ kind: 'deny' })
  })
  it('an admin whose classification cannot view reports-sa is denied', async () => {
    getAdminAccess.mockResolvedValue(adminAccess(['operations:reports-sa:read']))
    expect(await resolveRatesScope()).toEqual({ kind: 'deny' })
  })
  // MUTATION: drop the reports-admin check -> this case red (it would resolve ok).
  it('an admin without reports-admin VIEW is denied', async () => {
    getAdminAccess.mockResolvedValue(adminAccess(['operations:reports-admin:read']))
    expect(await resolveRatesScope()).toEqual({ kind: 'deny' })
  })
  it('an unexpected throw is an error with a fixed message (no raw text)', async () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    requireSaOrAdmin.mockRejectedValue(new Error('db exploded: secret detail'))
    expect(await resolveRatesScope()).toEqual({ kind: 'error', error: "Couldn't load this right now." })
    spy.mockRestore()
  })
  it('a Next control-flow error (redirect) is rethrown', async () => {
    requireSaOrAdmin.mockRejectedValue(redirectErr())
    await expect(resolveRatesScope()).rejects.toThrow('NEXT_REDIRECT')
  })
})

describe('uirCoachingAudience', () => {
  it('true when a UIR AI switch is on AND the scope resolves', async () => {
    expect(await uirCoachingAudience()).toBe(true)
  })
  it('true on a filing-only switch (rates exist once checks ran)', async () => {
    getGrammarModes.mockResolvedValue({ ...MODES, uir_review: 'off', uir_filing: 'pilot' })
    expect(await uirCoachingAudience()).toBe(true)
  })
  it('false while both UIR switches are Off', async () => {
    getGrammarModes.mockResolvedValue({ ...MODES, uir_review: 'off', uir_filing: 'off' })
    expect(await uirCoachingAudience()).toBe(false)
  })
  it('false when the scope is denied (supervisor)', async () => {
    requireSaOrAdmin.mockRejectedValue(forbidden())
    expect(await uirCoachingAudience()).toBe(false)
  })
  it('false when the scope errors, and when the settings read rejects (never throws)', async () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    requireSaOrAdmin.mockRejectedValue(new Error('boom'))
    await expect(uirCoachingAudience()).resolves.toBe(false)
    requireSaOrAdmin.mockResolvedValue(ADMIN)
    getGrammarModes.mockRejectedValue(new Error('settings down'))
    await expect(uirCoachingAudience()).resolves.toBe(false)
    spy.mockRestore()
  })
})

describe('matrix split: review = EDIT axis, rates = VIEW axis', () => {
  const ID = 'd0000000-0000-4000-8000-000000000001'
  // MUTATION: make reviewHint read the VIEW axis (requireSectionView) instead of EDIT -> the view-only admin's hint goes true, red.
  it('a view-only admin (reports-sa VIEW yes / EDIT no, reports-admin VIEW yes) sees rates but no review UI or counts', async () => {
    getAdminAccess.mockResolvedValue(adminAccess(['operations:reports-sa:write']))
    expect((await resolveRatesScope()).kind).toBe('ok')
    expect(await uirCoachingAudience()).toBe(true)
    expect(await reviewHint('uir_review')).toBe(false)
    expect(await getGrammarPendingCounts('uir', [ID])).toEqual({ ok: true, data: {} })
  })
  it('a pure supervisor gets no rates scope (the assignee CI counts path is unchanged and covered in ai-grammar-actions.test)', async () => {
    requireSaOrAdmin.mockRejectedValue(forbidden())
    getAdminAccess.mockResolvedValue({ ...adminAccess(), isAdmin: false, roles: ['supervisor'] })
    expect(await resolveRatesScope()).toEqual({ kind: 'deny' })
  })
})

describe('ciRatesAudience', () => {
  it('true only when the ci_review switch admits the viewer AND the scope resolves', async () => {
    expect(await ciRatesAudience()).toBe(true)
  })
  it('true for Pilot + super-admin', async () => {
    getGrammarModes.mockResolvedValue({ ...MODES, ci_review: 'pilot' })
    getAdminAccess.mockResolvedValue(adminAccess([], { isSuperAdmin: true }))
    expect(await ciRatesAudience()).toBe(true)
  })
  // MUTATION: drop the modeAllows check -> this case red.
  it('false while ci_review is Off, even with a resolving scope', async () => {
    getGrammarModes.mockResolvedValue({ ...MODES, ci_review: 'off' })
    expect((await resolveRatesScope()).kind).toBe('ok')
    expect(await ciRatesAudience()).toBe(false)
  })
  // MUTATION: pass `true` for isSuperAdmin (or drop modeAllows) -> this case red.
  it('false on Pilot for a non-super-admin', async () => {
    getGrammarModes.mockResolvedValue({ ...MODES, ci_review: 'pilot' })
    expect(await ciRatesAudience()).toBe(false)
  })
  // MUTATION: drop the resolveRatesScope().kind === 'ok' check -> this case red.
  it('false when the scope is denied (supervisor) even though the switch is on', async () => {
    requireSaOrAdmin.mockRejectedValue(forbidden())
    expect(await ciRatesAudience()).toBe(false)
  })
  it('false when the scope is denied for an empty SA scope', async () => {
    requireSaOrAdmin.mockResolvedValue(SA({ storeIds: [], detachmentIds: [] }))
    getAdminAccess.mockResolvedValue({ ...adminAccess(), isAdmin: false })
    expect(await ciRatesAudience()).toBe(false)
  })
  // MUTATION: remove the try/catch -> both rejections propagate, red.
  it('false (never throws) when the settings read rejects, when the access read rejects, and when the scope errors', async () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    getGrammarModes.mockRejectedValueOnce(new Error('settings down'))
    await expect(ciRatesAudience()).resolves.toBe(false)
    getAdminAccess.mockRejectedValueOnce(new Error('access down'))
    await expect(ciRatesAudience()).resolves.toBe(false)
    requireSaOrAdmin.mockRejectedValue(new Error('boom'))
    await expect(ciRatesAudience()).resolves.toBe(false)
    spy.mockRestore()
  })
})

describe('resolveRatesScope logging (hard rule h14)', () => {
  it('logs a constant message + the Error object for an Error, and only a fixed tag for a non-Error throw', async () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    requireSaOrAdmin.mockRejectedValueOnce(new Error('db exploded: secret detail'))
    await resolveRatesScope()
    expect(spy).toHaveBeenLastCalledWith('[ai-grammar] rates scope failed', { error: expect.any(Error) })
    requireSaOrAdmin.mockRejectedValueOnce('secret raw string')
    expect(await resolveRatesScope()).toEqual({ kind: 'error', error: "Couldn't load this right now." })
    expect(spy).toHaveBeenLastCalledWith('[ai-grammar] rates scope failed', { tag: 'non-error-throw' })
    expect(JSON.stringify(spy.mock.calls)).not.toContain('secret raw string')
    spy.mockRestore()
  })
})

describe('isDenial (the one shared copy)', () => {
  it('only an Error whose message starts with Forbidden', () => {
    expect(isDenial(new Error('Forbidden: x'))).toBe(true)
    expect(isDenial(new Error('connection reset'))).toBe(false)
    expect(isDenial('Forbidden: x')).toBe(false)
    expect(isDenial(null)).toBe(false)
  })
})
