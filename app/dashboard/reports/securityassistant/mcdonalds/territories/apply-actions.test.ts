import { beforeEach, describe, expect, it, vi } from 'vitest'

const h = vi.hoisted(() => ({
  rpc: vi.fn(),
  requireAdmin: vi.fn(),
  sectionGate: vi.fn(),
  rateGate: vi.fn(),
  audit: vi.fn(),
  revalidate: vi.fn(),
  adminCreated: vi.fn(),
}))

vi.mock('next/cache', () => ({ revalidatePath: (p: string) => h.revalidate(p) }))
vi.mock('@/lib/auth', () => ({ requireAdmin: () => h.requireAdmin() }))
vi.mock('@/lib/admin-rbac/require', () => ({ requireSectionEdit: (k: string) => h.sectionGate(k) }))
vi.mock('@/lib/rate-limit/wrap', () => ({
  gate: (...a: unknown[]) => h.rateGate(...a),
  rateLimitError: () => ({ error: 'rate_limit_exceeded', message: 'Slow down.' }),
}))
vi.mock('@/lib/audit-log', () => ({
  logAuditEvent: (e: unknown) => h.audit(e),
  AUDIT_ACTIONS: { saTerritory: { proposal_applied: 'sa_territory.proposal_applied' } },
}))
vi.mock('@/lib/supabase/admin', () => ({
  createAdminClient: () => {
    h.adminCreated()
    return { rpc: h.rpc }
  },
}))

import { applyProposal, previewApply } from './apply-actions'

const SESSION_USER = '11111111-1111-4111-8111-111111111111'
const SPOOFED = '99999999-9999-4999-8999-999999999999'
const PROPOSAL = '22222222-2222-4222-8222-222222222222'
const STORE = '33333333-3333-4333-8333-333333333333'
const SA_A = '55555555-5555-4555-8555-555555555555'
const SA_B = '66666666-6666-4666-8666-666666666666'
const HASH = 'd41d8cd98f00b204e9800998ecf8427e'
const BASE = '/dashboard/reports/securityassistant/mcdonalds'
const PS_BASE = '/dashboard/reports/securityassistant/planet-sports'

const DRY = {
  ok: true,
  dry_run: true,
  diff_hash: HASH,
  changes: [{ detachment_id: STORE, store_name: 'Store', store_code: 'S1', from_employee_id: SA_A, from_name: 'Ana', to_employee_id: SA_B, to_name: 'Ben' }],
  already_in_place: [],
}
const APPLIED = { ok: true, dry_run: false, status: 'applied', result: { stores_changed: 1, stores_already_in_place: 0, diff_hash: HASH } }

beforeEach(() => {
  h.rpc.mockReset().mockResolvedValue({ data: DRY, error: null })
  h.requireAdmin.mockReset().mockResolvedValue(undefined)
  h.sectionGate.mockReset().mockResolvedValue({ ok: true, access: { isAdmin: true, userId: SESSION_USER } })
  h.rateGate.mockReset().mockResolvedValue({ allowed: true })
  h.audit.mockReset().mockResolvedValue(undefined)
  h.revalidate.mockReset()
  h.adminCreated.mockReset()
  vi.spyOn(console, 'error').mockImplementation(() => {})
})

const ACTIONS: Array<[string, () => Promise<unknown>]> = [
  ['previewApply', () => previewApply({ proposalId: PROPOSAL })],
  ['applyProposal', () => applyProposal({ proposalId: PROPOSAL, expectedDiffHash: HASH })],
]

describe('authorization (h13): denials throw, before any database call', () => {
  it.each(ACTIONS)('%s: a non-admin (requireAdmin throws) stops everything', async (_n, run) => {
    h.requireAdmin.mockRejectedValue(new Error('Forbidden: admin role required'))
    await expect(run()).rejects.toThrow('Forbidden')
    expect(h.sectionGate).not.toHaveBeenCalled()
    expect(h.adminCreated).not.toHaveBeenCalled()
    expect(h.rpc).not.toHaveBeenCalled()
    expect(h.audit).not.toHaveBeenCalled()
    expect(h.revalidate).not.toHaveBeenCalled()
  })

  it.each(ACTIONS)('%s: a section-restricted admin is refused (throws) before any DB call', async (_n, run) => {
    h.sectionGate.mockResolvedValue({ ok: false, error: 'Read-only access for your classification' })
    await expect(run()).rejects.toThrow('Read-only access for your classification')
    expect(h.sectionGate).toHaveBeenCalledWith('reports-sa')
    expect(h.adminCreated).not.toHaveBeenCalled()
    expect(h.rpc).not.toHaveBeenCalled()
    expect(h.audit).not.toHaveBeenCalled()
    expect(h.revalidate).not.toHaveBeenCalled()
  })

  it.each(ACTIONS)('%s: the gates run in order, requireAdmin before the section check', async (_n, run) => {
    const order: string[] = []
    h.requireAdmin.mockImplementation(async () => void order.push('admin'))
    h.sectionGate.mockImplementation(async () => {
      order.push('section')
      return { ok: true, access: { isAdmin: true, userId: SESSION_USER } }
    })
    h.rateGate.mockImplementation(async () => {
      order.push('rate')
      return { allowed: true }
    })
    h.rpc.mockImplementation(async () => {
      order.push('rpc')
      return { data: DRY, error: null }
    })
    await run()
    expect(order.slice(0, 4)).toEqual(['admin', 'section', 'rate', 'rpc'])
  })

  it.each(ACTIONS)('%s: a section pass for a non-admin is still refused', async (_n, run) => {
    h.sectionGate.mockResolvedValue({ ok: true, access: { isAdmin: false, userId: SESSION_USER } })
    await expect(run()).rejects.toThrow('Forbidden')
    expect(h.rpc).not.toHaveBeenCalled()
  })

  it.each(ACTIONS)('%s: rate-limited -> friendly error, no DB call', async (_n, run) => {
    h.rateGate.mockResolvedValue({ allowed: false, retryAfter: 5 })
    expect(await run()).toEqual({ error: 'Slow down.' })
    expect(h.rpc).not.toHaveBeenCalled()
  })

  it.each(ACTIONS)('%s: a rethrown NEXT_REDIRECT is not swallowed', async (_n, run) => {
    h.rpc.mockRejectedValue(Object.assign(new Error('NEXT_REDIRECT'), { digest: 'NEXT_REDIRECT;replace;/login;307;' }))
    await expect(run()).rejects.toThrow('NEXT_REDIRECT')
  })
})

describe('the actor is the verified session user, never input', () => {
  it('previewApply sends the session user and ignores any actor in the input', async () => {
    await previewApply({ proposalId: PROPOSAL, actor: SPOOFED, p_actor: SPOOFED } as never)
    expect(h.rpc).toHaveBeenCalledWith('sa_territory_apply', {
      p_actor: SESSION_USER,
      p_proposal_id: PROPOSAL,
      p_dry_run: true,
      p_expected_diff_hash: null,
    })
  })

  it('applyProposal sends the session user and the confirmed hash', async () => {
    h.rpc.mockResolvedValue({ data: APPLIED, error: null })
    await applyProposal({ proposalId: PROPOSAL, expectedDiffHash: HASH, actor: SPOOFED } as never)
    expect(h.rpc).toHaveBeenCalledWith('sa_territory_apply', {
      p_actor: SESSION_USER,
      p_proposal_id: PROPOSAL,
      p_dry_run: false,
      p_expected_diff_hash: HASH,
    })
  })
})

describe('input validation happens before the database', () => {
  it('rejects a bad proposal id', async () => {
    expect(await previewApply({ proposalId: 'nope' })).toHaveProperty('error')
    expect(await applyProposal({ proposalId: 'nope', expectedDiffHash: HASH })).toHaveProperty('error')
    expect(h.rpc).not.toHaveBeenCalled()
  })

  it('rejects a missing or malformed hash on the real run', async () => {
    expect(await applyProposal({ proposalId: PROPOSAL, expectedDiffHash: '' })).toHaveProperty('error')
    expect(await applyProposal({ proposalId: PROPOSAL, expectedDiffHash: 'drop table' })).toHaveProperty('error')
    expect(h.rpc).not.toHaveBeenCalled()
    expect(h.adminCreated).not.toHaveBeenCalled()
  })
})

describe('previewApply', () => {
  it('returns the parsed diff and writes nothing (no audit, no revalidation)', async () => {
    const res = await previewApply({ proposalId: PROPOSAL })
    expect(res).toMatchObject({ ok: true, data: { kind: 'preview', diffHash: HASH } })
    expect(h.audit).not.toHaveBeenCalled()
    expect(h.revalidate).not.toHaveBeenCalled()
  })

  it.each([
    ['refused', { ok: false, reason: 'refused', refusals: [{ detachment_id: STORE, store_name: 'S', store_code: null, code: 'unresolved' }] }],
    ['busy', { ok: false, reason: 'busy' }],
    ['discarded', { ok: false, reason: 'discarded' }],
    ['not_found', { ok: false, reason: 'not_found' }],
  ])('passes a %s answer through as data', async (kind, data) => {
    h.rpc.mockResolvedValue({ data, error: null })
    expect(await previewApply({ proposalId: PROPOSAL })).toMatchObject({ ok: true, data: { kind } })
  })

  it('does not trust a dry run that claims it applied', async () => {
    h.rpc.mockResolvedValue({ data: APPLIED, error: null })
    expect(await previewApply({ proposalId: PROPOSAL })).toEqual({ error: 'Could not check the changes. Please try again.' })
    expect(h.audit).not.toHaveBeenCalled()
  })

  it('maps an RPC error and a malformed answer to the fixed retry text', async () => {
    h.rpc.mockResolvedValue({ data: null, error: { code: '42501', message: 'secret internals' } })
    const a = await previewApply({ proposalId: PROPOSAL })
    h.rpc.mockResolvedValue({ data: { weird: true }, error: null })
    const b = await previewApply({ proposalId: PROPOSAL })
    expect(a).toEqual({ error: 'Could not check the changes. Please try again.' })
    expect(b).toEqual(a)
    expect(JSON.stringify([a, b])).not.toContain('secret')
  })
})

describe('applyProposal', () => {
  it('audits ids, counts and the hash only, then revalidates manpower, DMC, dashboard and the tab', async () => {
    h.rpc.mockResolvedValue({ data: APPLIED, error: null })
    const res = await applyProposal({ proposalId: PROPOSAL, expectedDiffHash: HASH })
    expect(res).toMatchObject({ ok: true, data: { kind: 'applied', alreadyApplied: false, result: { storesChanged: 1 } } })
    expect(h.audit).toHaveBeenCalledTimes(1)
    expect(h.audit).toHaveBeenCalledWith({
      action: 'sa_territory.proposal_applied',
      resourceType: 'sa_territory_proposal',
      resourceId: PROPOSAL,
      metadata: { proposalId: PROPOSAL, storesChanged: 1, storesAlreadyInPlace: 0, diffHash: HASH },
    })
    expect(h.revalidate.mock.calls.map((c) => c[0]).sort()).toEqual(
      [
        `${BASE}/dashboard`, `${BASE}/dtr`, `${BASE}/manpower`, `${BASE}/territories`,
        `${PS_BASE}/dashboard`, `${PS_BASE}/dtr`, `${PS_BASE}/manpower`, `${PS_BASE}/territories`,
      ].sort(),
    )
  })

  it('an idempotent repeat is not audited again', async () => {
    h.rpc.mockResolvedValue({ data: { ok: true, status: 'already_applied', result: APPLIED.result }, error: null })
    const res = await applyProposal({ proposalId: PROPOSAL, expectedDiffHash: HASH })
    expect(res).toMatchObject({ ok: true, data: { kind: 'applied', alreadyApplied: true } })
    expect(h.audit).not.toHaveBeenCalled()
  })

  it.each([
    ['diff_changed', { ok: false, reason: 'diff_changed', diff_hash: HASH }],
    ['busy', { ok: false, reason: 'busy' }],
    ['refused', { ok: false, reason: 'refused', refusals: [{ detachment_id: STORE, store_name: 'S', store_code: null, code: 'conflict' }] }],
    ['discarded', { ok: false, reason: 'discarded' }],
  ])('%s: returned as data with no audit and no revalidation', async (kind, data) => {
    h.rpc.mockResolvedValue({ data, error: null })
    expect(await applyProposal({ proposalId: PROPOSAL, expectedDiffHash: HASH })).toMatchObject({ ok: true, data: { kind } })
    expect(h.audit).not.toHaveBeenCalled()
    expect(h.revalidate).not.toHaveBeenCalled()
  })

  it('an RPC error or an unexpected answer is the fixed retry text, with no audit', async () => {
    const text = 'Could not apply the proposal. Refresh the page to see whether it went through, then try again if it did not.'
    h.rpc.mockResolvedValue({ data: null, error: { code: '55P03', message: 'lock detail' } })
    expect(await applyProposal({ proposalId: PROPOSAL, expectedDiffHash: HASH })).toEqual({ error: text })
    h.rpc.mockResolvedValue({ data: DRY, error: null })
    expect(await applyProposal({ proposalId: PROPOSAL, expectedDiffHash: HASH })).toEqual({ error: text })
    expect(h.audit).not.toHaveBeenCalled()
    expect(h.revalidate).not.toHaveBeenCalled()
  })
})
