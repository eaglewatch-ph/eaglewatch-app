import { beforeEach, describe, expect, it, vi } from 'vitest'

const h = vi.hoisted(() => ({
  rpc: vi.fn(),
  requireAdmin: vi.fn(),
  sectionGate: vi.fn(),
  rateGate: vi.fn(),
  audit: vi.fn(),
  revalidate: vi.fn(),
  adminCreated: vi.fn(),
  loadRows: vi.fn(),
  clientId: vi.fn(),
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
  AUDIT_ACTIONS: {
    saTerritory: {
      proposal_created: 'sa_territory.proposal_created',
      proposal_renamed: 'sa_territory.proposal_renamed',
      row_set: 'sa_territory.row_set',
      rows_cleared: 'sa_territory.rows_cleared',
      rebased: 'sa_territory.rebased',
      imported: 'sa_territory.imported',
      proposal_discarded: 'sa_territory.proposal_discarded',
    },
  },
}))
vi.mock('@/lib/supabase/admin', () => ({
  createAdminClient: () => {
    h.adminCreated()
    return { rpc: h.rpc }
  },
}))
vi.mock('@/lib/supabase/server', () => ({ createClient: async () => ({ __session: true }) }))
vi.mock('@/lib/sa-territories/load', () => ({ resolveTerritoryClientId: (...a: unknown[]) => h.clientId(...a) }))
vi.mock('@/lib/sa-territories/load-proposals', () => ({ loadProposalRows: (...a: unknown[]) => h.loadRows(...a) }))

import {
  clearProposalRows,
  createProposal,
  discardProposal,
  importProposalRows,
  rebaseProposalRows,
  renameProposal,
  revalidateTerritories,
  setProposalRow,
} from './actions'

const SESSION_USER = '11111111-1111-4111-8111-111111111111'
const SPOOFED = '99999999-9999-4999-8999-999999999999'
const PROPOSAL = '22222222-2222-4222-8222-222222222222'
const STORE_A = '33333333-3333-4333-8333-333333333333'
const STORE_B = '44444444-4444-4444-8444-444444444444'
const SA_1 = '55555555-5555-4555-8555-555555555555'
const CLIENT = '66666666-6666-4666-8666-666666666666'
const PATH = '/dashboard/reports/securityassistant/mcdonalds/territories'

beforeEach(() => {
  h.rpc.mockReset().mockResolvedValue({ data: null, error: null })
  h.requireAdmin.mockReset().mockResolvedValue(undefined)
  h.sectionGate.mockReset().mockResolvedValue({ ok: true, access: { isAdmin: true, userId: SESSION_USER } })
  h.rateGate.mockReset().mockResolvedValue({ allowed: true })
  h.audit.mockReset().mockResolvedValue(undefined)
  h.revalidate.mockReset()
  h.adminCreated.mockReset()
  h.loadRows.mockReset().mockResolvedValue([])
  h.clientId.mockReset().mockResolvedValue(CLIENT)
  vi.spyOn(console, 'error').mockImplementation(() => {})
})

// Every action with valid input and the RPC reply it expects, to drive the cross-cutting guarantees.
const ACTIONS: Array<[string, () => Promise<unknown>, string, unknown]> = [
  ['createProposal', () => createProposal({ name: 'North' }), 'sa_territory_create_proposal', PROPOSAL],
  ['renameProposal', () => renameProposal({ proposalId: PROPOSAL, name: 'South' }), 'sa_territory_rename_proposal', null],
  ['discardProposal', () => discardProposal({ proposalId: PROPOSAL }), 'sa_territory_discard_proposal', null],
  [
    'setProposalRow',
    () => setProposalRow({ proposalId: PROPOSAL, detachmentId: STORE_A, employeeId: SA_1 }),
    'sa_territory_set_row',
    { detachment_id: STORE_A, proposed_employee_id: SA_1, proposed_sa_label: null, base_employee_ids: [] },
  ],
  ['clearProposalRows', () => clearProposalRows({ proposalId: PROPOSAL, detachmentIds: [STORE_A] }), 'sa_territory_clear_rows', 1],
  [
    'rebaseProposalRows',
    () => rebaseProposalRows({ proposalId: PROPOSAL }),
    'sa_territory_rebase_rows',
    { rebased: 0, ineligible: [], needs_review: [] },
  ],
  [
    'importProposalRows',
    () => importProposalRows({ proposalId: PROPOSAL, rows: [{ detachment_id: STORE_A, employee_id: SA_1, label: null }] }),
    'sa_territory_import_rows',
    { upserted: 1 },
  ],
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
    expect(h.clientId).not.toHaveBeenCalled()
    expect(h.audit).not.toHaveBeenCalled()
  })

  it.each(ACTIONS)('%s: requireSectionEdit passing a non-admin through is still refused', async (_n, run) => {
    h.sectionGate.mockResolvedValue({ ok: true, access: { isAdmin: false, userId: SESSION_USER } })
    await expect(run()).rejects.toThrow('Forbidden')
    expect(h.rpc).not.toHaveBeenCalled()
  })

  it.each(ACTIONS)('%s: rate-limited -> friendly error, no DB call', async (_n, run) => {
    h.rateGate.mockResolvedValue({ allowed: false, retryAfter: 5 })
    expect(await run()).toEqual({ error: 'Slow down.' })
    expect(h.rpc).not.toHaveBeenCalled()
    expect(h.audit).not.toHaveBeenCalled()
  })

  it('revalidateTerritories carries the same gates', async () => {
    h.sectionGate.mockResolvedValue({ ok: false, error: 'Read-only access for your classification' })
    await expect(revalidateTerritories()).rejects.toThrow('Read-only')
    expect(h.revalidate).not.toHaveBeenCalled()
    h.sectionGate.mockResolvedValue({ ok: true, access: { isAdmin: true, userId: SESSION_USER } })
    expect(await revalidateTerritories()).toEqual({ ok: true, data: { revalidated: true } })
    expect(h.revalidate).toHaveBeenCalledTimes(2)
  })
})

describe('actor id comes from the session, never from input', () => {
  it.each(ACTIONS)('%s passes the verified user id as p_actor', async (_n, run, fn, reply) => {
    h.rpc.mockResolvedValue({ data: reply, error: null })
    await run()
    expect(h.rpc).toHaveBeenCalledTimes(1)
    expect(h.rpc.mock.calls[0][0]).toBe(fn)
    expect(h.rpc.mock.calls[0][1].p_actor).toBe(SESSION_USER)
  })

  it('a spoofed actor / client id smuggled into the input is ignored', async () => {
    h.rpc.mockResolvedValue({ data: PROPOSAL, error: null })
    await createProposal({ name: 'North', actorId: SPOOFED, p_actor: SPOOFED, clientId: SPOOFED } as never)
    const args = h.rpc.mock.calls[0][1]
    expect(args.p_actor).toBe(SESSION_USER)
    expect(args.p_client_id).toBe(CLIENT)
    expect(JSON.stringify(args)).not.toContain(SPOOFED)

    h.rpc.mockReset().mockResolvedValue({ data: { upserted: 1 }, error: null })
    await importProposalRows({
      proposalId: PROPOSAL,
      rows: [{ detachment_id: STORE_A, employee_id: SA_1, label: null, p_actor: SPOOFED } as never],
      actorId: SPOOFED,
    } as never)
    const importArgs = h.rpc.mock.calls[0][1]
    expect(importArgs.p_actor).toBe(SESSION_USER)
    expect(JSON.stringify(importArgs)).not.toContain(SPOOFED)
  })
})

describe('every action ignores an actor id smuggled into its input', () => {
  const spoof = { actorId: SPOOFED, p_actor: SPOOFED, userId: SPOOFED }
  const spoofed: Array<[string, () => Promise<unknown>, unknown]> = [
    ['renameProposal', () => renameProposal({ proposalId: PROPOSAL, name: 'x', ...spoof }), null],
    ['discardProposal', () => discardProposal({ proposalId: PROPOSAL, ...spoof }), null],
    ['setProposalRow', () => setProposalRow({ proposalId: PROPOSAL, detachmentId: STORE_A, employeeId: SA_1, ...spoof }),
      { detachment_id: STORE_A, proposed_employee_id: SA_1, proposed_sa_label: null, base_employee_ids: [] }],
    ['clearProposalRows', () => clearProposalRows({ proposalId: PROPOSAL, detachmentIds: [STORE_A], ...spoof }), 1],
    ['rebaseProposalRows', () => rebaseProposalRows({ proposalId: PROPOSAL, ...spoof }), { rebased: 0, ineligible: [], needs_review: [] }],
  ]
  it.each(spoofed)('%s', async (_n, run, reply) => {
    h.rpc.mockResolvedValue({ data: reply, error: null })
    await run()
    expect(h.rpc).toHaveBeenCalledTimes(1)
    expect(h.rpc.mock.calls[0][1].p_actor).toBe(SESSION_USER)
    expect(JSON.stringify(h.rpc.mock.calls[0][1])).not.toContain(SPOOFED)
  })
})

describe('input validation happens before any database call', () => {
  const calls: Array<[string, () => Promise<unknown>]> = [
    ['createProposal empty name', () => createProposal({ name: '   ' })],
    ['createProposal name too long', () => createProposal({ name: 'x'.repeat(81) })],
    ['createProposal note too long', () => createProposal({ name: 'ok', note: 'n'.repeat(2001) })],
    ['renameProposal bad id', () => renameProposal({ proposalId: 'nope', name: 'ok' })],
    ['renameProposal empty name', () => renameProposal({ proposalId: PROPOSAL, name: '' })],
    ['discardProposal bad id', () => discardProposal({ proposalId: '123' })],
    ['setProposalRow bad store id', () => setProposalRow({ proposalId: PROPOSAL, detachmentId: 'x', employeeId: SA_1 })],
    ['setProposalRow bad employee id', () => setProposalRow({ proposalId: PROPOSAL, detachmentId: STORE_A, employeeId: 'x' })],
    ['setProposalRow neither target', () => setProposalRow({ proposalId: PROPOSAL, detachmentId: STORE_A })],
    ['setProposalRow both targets', () => setProposalRow({ proposalId: PROPOSAL, detachmentId: STORE_A, employeeId: SA_1, label: 'TBD' })],
    ['setProposalRow long label', () => setProposalRow({ proposalId: PROPOSAL, detachmentId: STORE_A, label: 'l'.repeat(81) })],
    ['clearProposalRows empty', () => clearProposalRows({ proposalId: PROPOSAL, detachmentIds: [] })],
    ['clearProposalRows bad id', () => clearProposalRows({ proposalId: PROPOSAL, detachmentIds: [STORE_A, 'x'] })],
    ['rebaseProposalRows bad id', () => rebaseProposalRows({ proposalId: 'x' })],
    ['importProposalRows empty', () => importProposalRows({ proposalId: PROPOSAL, rows: [] })],
    ['importProposalRows too many', () => importProposalRows({
      proposalId: PROPOSAL,
      rows: Array.from({ length: 1001 }, () => ({ detachment_id: STORE_A, employee_id: SA_1, label: null })),
    })],
    ['importProposalRows row with neither target', () => importProposalRows({
      proposalId: PROPOSAL,
      rows: [{ detachment_id: STORE_A, employee_id: null, label: null }],
    })],
    ['importProposalRows row with both targets', () => importProposalRows({
      proposalId: PROPOSAL,
      rows: [{ detachment_id: STORE_A, employee_id: SA_1, label: 'TBD' }],
    })],
    ['importProposalRows bad store id', () => importProposalRows({
      proposalId: PROPOSAL,
      rows: [{ detachment_id: 'x', employee_id: SA_1, label: null }],
    })],
  ]
  it.each(calls)('%s -> { error }, no admin client, no RPC, no audit', async (_n, run) => {
    const r = (await run()) as { error?: string }
    expect(typeof r.error).toBe('string')
    expect(h.adminCreated).not.toHaveBeenCalled()
    expect(h.rpc).not.toHaveBeenCalled()
    expect(h.audit).not.toHaveBeenCalled()
    expect(h.revalidate).not.toHaveBeenCalled()
  })
})

describe('results carry what the editor paints (h22), audit is ids and counts only, one revalidate', () => {
  it('createProposal trims, resolves the client server-side and returns the new proposal', async () => {
    h.rpc.mockResolvedValue({ data: PROPOSAL, error: null })
    const r = await createProposal({ name: '  North  ', note: '  why  ' })
    expect(h.rpc).toHaveBeenCalledWith('sa_territory_create_proposal', {
      p_actor: SESSION_USER,
      p_client_id: CLIENT,
      p_name: 'North',
      p_note: 'why',
    })
    expect(r).toEqual({
      ok: true,
      data: { proposal: { id: PROPOSAL, clientId: CLIENT, name: 'North', note: 'why', status: 'draft', createdAt: null, updatedAt: null } },
    })
    expect(h.audit).toHaveBeenCalledWith({
      action: 'sa_territory.proposal_created',
      resourceType: 'sa_territory_proposal',
      resourceId: PROPOSAL,
      metadata: { proposalId: PROPOSAL, clientId: CLIENT },
    })
    expect(h.revalidate).toHaveBeenCalledTimes(2)
    expect(h.revalidate).toHaveBeenCalledWith(PATH)
  })

  it('createProposal with clientKey planet_sports creates against the Planet Sports client; an unknown key is refused before any lookup or RPC', async () => {
    h.rpc.mockResolvedValue({ data: PROPOSAL, error: null })
    h.clientId.mockResolvedValue('77777777-7777-4777-8777-777777777777')
    const r = await createProposal({ name: 'North', clientKey: 'planet_sports' })
    expect(h.clientId).toHaveBeenCalledWith({ __session: true }, 'planet_sports')
    expect(h.rpc.mock.calls[0][1].p_client_id).toBe('77777777-7777-4777-8777-777777777777')
    expect(r).toMatchObject({ ok: true, data: { proposal: { clientId: '77777777-7777-4777-8777-777777777777' } } })

    h.rpc.mockClear()
    h.clientId.mockClear()
    const bad = await createProposal({ name: 'North', clientKey: 'toString' as never })
    expect(bad).toEqual({ error: expect.stringMatching(/not valid/) })
    expect(h.clientId).not.toHaveBeenCalled()
    expect(h.rpc).not.toHaveBeenCalled()
  })

  it('createProposal refuses an explicit null or empty clientKey (only a missing key defaults to McDonald\'s), before any lookup or RPC', async () => {
    for (const clientKey of [null, ''] as const) {
      const r = await createProposal({ name: 'North', clientKey: clientKey as never })
      expect(r).toEqual({ error: expect.stringMatching(/not valid/) })
    }
    expect(h.clientId).not.toHaveBeenCalled()
    expect(h.rpc).not.toHaveBeenCalled()
  })

  it('a write revalidates every client\'s Territories tab (proposal-id actions carry no client input)', async () => {
    await renameProposal({ proposalId: PROPOSAL, name: 'x' })
    expect(h.revalidate.mock.calls.map((c) => c[0]).sort()).toEqual([
      '/dashboard/reports/securityassistant/mcdonalds/territories',
      '/dashboard/reports/securityassistant/planet-sports/territories',
    ])
  })

  it('renameProposal / discardProposal return the id and audit the id only', async () => {
    expect(await renameProposal({ proposalId: PROPOSAL, name: ' New name ' })).toEqual({
      ok: true,
      data: { proposalId: PROPOSAL, name: 'New name' },
    })
    expect(h.audit).toHaveBeenLastCalledWith(
      expect.objectContaining({ action: 'sa_territory.proposal_renamed', metadata: { proposalId: PROPOSAL } }),
    )
    expect(JSON.stringify(h.audit.mock.calls[0][0])).not.toContain('New name')

    expect(await discardProposal({ proposalId: PROPOSAL })).toEqual({ ok: true, data: { proposalId: PROPOSAL } })
    expect(h.audit).toHaveBeenLastCalledWith(
      expect.objectContaining({ action: 'sa_territory.proposal_discarded', metadata: { proposalId: PROPOSAL } }),
    )
    expect(h.revalidate).toHaveBeenCalledTimes(4)
  })

  it('setProposalRow returns the written row (camelCased) and never logs the label text', async () => {
    h.rpc.mockResolvedValue({
      data: { detachment_id: STORE_A, proposed_employee_id: null, proposed_sa_label: 'New SA - Reyes', base_employee_ids: [SA_1] },
      error: null,
    })
    const r = await setProposalRow({ proposalId: PROPOSAL, detachmentId: STORE_A, label: '  New SA - Reyes ' })
    expect(h.rpc).toHaveBeenCalledWith('sa_territory_set_row', {
      p_actor: SESSION_USER,
      p_proposal_id: PROPOSAL,
      p_detachment_id: STORE_A,
      p_employee_id: null,
      p_label: 'New SA - Reyes',
    })
    expect(r).toEqual({
      ok: true,
      data: {
        proposalId: PROPOSAL,
        row: { detachmentId: STORE_A, proposedEmployeeId: null, proposedSaLabel: 'New SA - Reyes', baseEmployeeIds: [SA_1] },
      },
    })
    const audited = h.audit.mock.calls[0][0]
    expect(audited.action).toBe('sa_territory.row_set')
    expect(audited.metadata).toEqual({ proposalId: PROPOSAL, detachmentId: STORE_A, employeeId: null, labelOnly: true })
    expect(JSON.stringify(audited)).not.toContain('Reyes')
  })

  it('setProposalRow: an unreadable function reply is a retry error, not a success', async () => {
    h.rpc.mockResolvedValue({ data: { nonsense: true }, error: null })
    expect(await setProposalRow({ proposalId: PROPOSAL, detachmentId: STORE_A, employeeId: SA_1 })).toEqual({
      error: 'Could not save that change. Please try again.',
    })
    expect(h.audit).not.toHaveBeenCalled()
    expect(h.revalidate).not.toHaveBeenCalled()
  })

  it('clearProposalRows dedupes ids and audits the count', async () => {
    h.rpc.mockResolvedValue({ data: 2, error: null })
    const r = await clearProposalRows({ proposalId: PROPOSAL, detachmentIds: [STORE_A, STORE_B, STORE_A] })
    expect(h.rpc).toHaveBeenCalledWith('sa_territory_clear_rows', {
      p_actor: SESSION_USER,
      p_proposal_id: PROPOSAL,
      p_detachment_ids: [STORE_A, STORE_B],
    })
    expect(r).toEqual({ ok: true, data: { proposalId: PROPOSAL, detachmentIds: [STORE_A, STORE_B], cleared: 2 } })
    expect(h.audit).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'sa_territory.rows_cleared',
        metadata: { proposalId: PROPOSAL, count: 2, requested: 2, detachmentIds: [STORE_A, STORE_B] },
      }),
    )
  })

  it('rebaseProposalRows returns the flagged ids and the fresh rows', async () => {
    const fresh = [{ detachmentId: STORE_A, proposedEmployeeId: SA_1, proposedSaLabel: null, baseEmployeeIds: [] }]
    h.rpc.mockResolvedValue({ data: { rebased: 3, ineligible: [STORE_A], needs_review: [STORE_B, 'junk'] }, error: null })
    h.loadRows.mockResolvedValue(fresh)
    const r = await rebaseProposalRows({ proposalId: PROPOSAL })
    expect(r).toEqual({
      ok: true,
      data: { proposalId: PROPOSAL, rebased: 3, noChange: null, ineligible: [STORE_A], needsReview: [STORE_B], rows: fresh },
    })
    expect(h.audit).toHaveBeenCalledWith(
      expect.objectContaining({ action: 'sa_territory.rebased', metadata: { proposalId: PROPOSAL, count: 3, ineligible: 1, needsReview: 1 } }),
    )
  })

  // #3456: a tab with stale bases must not invent "now changes nothing" rows; the count is the rebase transaction's own.
  it('rebaseProposalRows passes the transaction\'s no_change through, and null (not 0) from a function that lacks the key', async () => {
    h.rpc.mockResolvedValue({ data: { rebased: 0, no_change: 0, ineligible: [], needs_review: [] }, error: null })
    expect(await rebaseProposalRows({ proposalId: PROPOSAL })).toMatchObject({ ok: true, data: { rebased: 0, noChange: 0 } })
    h.rpc.mockResolvedValue({ data: { rebased: 2, no_change: 1, ineligible: [], needs_review: [] }, error: null })
    expect(await rebaseProposalRows({ proposalId: PROPOSAL })).toMatchObject({ ok: true, data: { rebased: 2, noChange: 1 } })
    // More no-change rows than rebased rows is impossible: treated as unknown, so the editor falls back instead of showing it.
    h.rpc.mockResolvedValue({ data: { rebased: 1, no_change: 5, ineligible: [], needs_review: [] }, error: null })
    expect(await rebaseProposalRows({ proposalId: PROPOSAL })).toMatchObject({ ok: true, data: { rebased: 1, noChange: null } })
  })

  // #3457: the import totals are the write's own, so a later edit by another editor cannot change this import's description.
  it('importProposalRows passes moves and no_change through, and null for both from a function that lacks them', async () => {
    const rows = [{ detachment_id: STORE_A, employee_id: SA_1, label: null }]
    h.rpc.mockResolvedValue({ data: { upserted: 3, moves: 2, no_change: 1 }, error: null })
    expect(await importProposalRows({ proposalId: PROPOSAL, rows })).toMatchObject({ ok: true, data: { upserted: 3, moves: 2, noChange: 1 } })
    h.rpc.mockResolvedValue({ data: { upserted: 3 }, error: null })
    expect(await importProposalRows({ proposalId: PROPOSAL, rows })).toMatchObject({ ok: true, data: { upserted: 3, moves: null, noChange: null } })
    // A half answer (or totals that do not add up to upserted) is never mixed with the fallback.
    h.rpc.mockResolvedValue({ data: { upserted: 3, no_change: 1 }, error: null })
    expect(await importProposalRows({ proposalId: PROPOSAL, rows })).toMatchObject({ ok: true, data: { moves: null, noChange: null } })
  })

  it('a failed read-back after a successful write still reports success with rows: null', async () => {
    h.rpc.mockResolvedValue({ data: { upserted: 1 }, error: null })
    h.loadRows.mockRejectedValue(new Error('Could not load the proposals. Please try again.'))
    const r = await importProposalRows({ proposalId: PROPOSAL, rows: [{ detachment_id: STORE_A, employee_id: SA_1, label: null }] })
    expect(r).toEqual({ ok: true, data: { proposalId: PROPOSAL, upserted: 1, moves: null, noChange: null, rows: null } })
  })

  it('importProposalRows sends one batch of only the three payload keys and audits counts', async () => {
    h.rpc.mockResolvedValue({ data: { upserted: 2 }, error: null })
    const r = await importProposalRows({
      proposalId: PROPOSAL,
      rows: [
        { detachment_id: STORE_A, employee_id: SA_1, label: null },
        { detachment_id: STORE_B, employee_id: null, label: ' New SA ' },
      ],
    })
    expect(h.rpc).toHaveBeenCalledTimes(1)
    expect(h.rpc).toHaveBeenCalledWith('sa_territory_import_rows', {
      p_actor: SESSION_USER,
      p_proposal_id: PROPOSAL,
      p_rows: [
        { detachment_id: STORE_A, employee_id: SA_1, label: null },
        { detachment_id: STORE_B, employee_id: null, label: 'New SA' },
      ],
    })
    expect(r).toMatchObject({ ok: true, data: { proposalId: PROPOSAL, upserted: 2 } })
    expect(h.audit).toHaveBeenCalledWith(
      expect.objectContaining({ action: 'sa_territory.imported', metadata: { proposalId: PROPOSAL, count: 2, submitted: 2 } }),
    )
    expect(h.revalidate).toHaveBeenCalledTimes(2)
  })

  it('{ revalidate: false } skips the revalidation (batched per-click writes)', async () => {
    h.rpc.mockResolvedValue({ data: 1, error: null })
    await clearProposalRows({ proposalId: PROPOSAL, detachmentIds: [STORE_A] }, { revalidate: false })
    expect(h.revalidate).not.toHaveBeenCalled()
    expect(h.audit).toHaveBeenCalledTimes(1)
  })
})

describe('error paths return fixed text, never exception text', () => {
  const RETRY = 'Could not save that change. Please try again.'

  it.each(ACTIONS)('%s: an unrecognised database error -> the fixed retry line, no audit, no revalidate', async (_n, run) => {
    h.rpc.mockResolvedValue({ data: null, error: { code: 'XX000', message: 'relation "secret_table" exploded at 14.5,121.0', details: 'Maria Santos' } })
    const r = (await run()) as { error: string }
    expect(r).toEqual({ error: RETRY })
    expect(JSON.stringify(r)).not.toMatch(/secret_table|Maria|14\.5/)
    expect(h.audit).not.toHaveBeenCalled()
    expect(h.revalidate).not.toHaveBeenCalled()
  })

  it.each(ACTIONS)('%s: a thrown failure (network) -> the fixed retry line', async (_n, run) => {
    h.rpc.mockRejectedValue(new Error('connect ECONNREFUSED 10.0.0.1:5432'))
    const r = (await run()) as { error: string }
    expect(r).toEqual({ error: RETRY })
    expect(h.audit).not.toHaveBeenCalled()
  })

  it('logs a constant message with a code only for an unknown failure (h14)', async () => {
    h.rpc.mockResolvedValue({ data: null, error: { code: 'XX000', message: 'boom with a name: Maria' } })
    await discardProposal({ proposalId: PROPOSAL })
    const spy = vi.mocked(console.error)
    expect(spy).toHaveBeenCalledWith('[sa-territories] proposal write failed', { kind: 'discard', code: 'XX000' })
    expect(JSON.stringify(spy.mock.calls)).not.toContain('Maria')
  })

  it('rethrows NEXT_REDIRECT instead of swallowing it', async () => {
    const redirect = Object.assign(new Error('NEXT_REDIRECT'), { digest: 'NEXT_REDIRECT;replace;/login;307;' })
    h.rpc.mockRejectedValue(redirect)
    await expect(discardProposal({ proposalId: PROPOSAL })).rejects.toBe(redirect)
  })

  it('maps a deliberate SQL refusal to its fixed sentence', async () => {
    h.rpc.mockResolvedValue({ data: null, error: { code: '23505', message: 'sa_territory: duplicate_name' } })
    expect(await createProposal({ name: 'North' })).toEqual({
      error: 'A draft proposal with that name already exists. Choose a different name.',
    })
    h.rpc.mockResolvedValue({ data: null, error: { code: '22023', message: 'sa_territory: needs_review' } })
    expect(await setProposalRow({ proposalId: PROPOSAL, detachmentId: STORE_A, employeeId: SA_1 })).toEqual({
      error: 'That store has an inconsistent SA assignment. Fix it first (see the needs-review list).',
    })
    h.rpc.mockResolvedValue({ data: null, error: { code: '55000', message: 'sa_territory: proposal_not_draft' } })
    expect(await rebaseProposalRows({ proposalId: PROPOSAL })).toEqual({
      error: 'That proposal is no longer a draft, so it cannot be changed. Refresh the page.',
    })
    expect(h.audit).not.toHaveBeenCalled()
  })

  it('a message that merely starts with the prefix but is not a known code is not echoed', async () => {
    h.rpc.mockResolvedValue({ data: null, error: { code: '22023', message: 'sa_territory: some_new_code Maria' } })
    expect(await discardProposal({ proposalId: PROPOSAL })).toEqual({ error: RETRY })
  })

  it('an actor refused by the SQL (42501) gets the not-allowed sentence', async () => {
    h.rpc.mockResolvedValue({ data: null, error: { code: '42501', message: 'sa_territory: actor is not an active admin-tier user' } })
    expect(await discardProposal({ proposalId: PROPOSAL })).toEqual({ error: 'You are not allowed to change territory proposals.' })
  })

  it('import_rejected lists the refused rows with whitelisted fields only', async () => {
    h.rpc.mockResolvedValue({
      data: null,
      error: {
        code: '22023',
        message: 'sa_territory: import_rejected',
        details: JSON.stringify([
          { index: 0, detachment_id: STORE_A, problem: 'needs_review' },
          { index: 3, detachment_id: 'not-a-uuid', problem: 'weird <script>' },
        ]),
      },
    })
    const r = await importProposalRows({ proposalId: PROPOSAL, rows: [{ detachment_id: STORE_A, employee_id: SA_1, label: null }] })
    expect(r).toEqual({
      error: 'Some rows were refused, so nothing was imported. Fix them and import again.',
      refused: [
        { index: 0, detachmentId: STORE_A, problem: 'needs_review' },
        { index: 3, detachmentId: null, problem: 'unknown' },
      ],
    })
    expect(h.audit).not.toHaveBeenCalled()
  })
})
