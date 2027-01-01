import { beforeEach, describe, expect, it, vi } from 'vitest'

// The three role-change entry points share ONE internal core that calls the reclassify_employee RPC. These tests pin
// the gates (HR vs Clients, denied section, non-admin), the server-side login-account resolution (forged ids ignored,
// protected / system accounts and a missing Manage Users edit skipped), fixed error text, and the audit trail: the RPC
// writes the audit_log rows itself (p_audit, same transaction), so the app writes none and refuses an unresolved actor.

const SYSTEM_ACTOR = '00000000-0000-0000-0000-00000000dead'

const m = vi.hoisted(() => ({
  gateResult: { ok: true } as { ok: boolean; error?: string; access?: unknown },
  sectionsAsked: [] as string[],
  /** Sections whose edit gate is denied (per section, on top of gateResult). */
  deniedSections: new Set<string>(),
  adminOk: true,
  rateAllowed: true,
  employee: null as Record<string, unknown> | null,
  editDenied: new Set<string>(),
  /** Login accounts that have no profiles row (requireUserEditPermission throws 'Target user not found' for them). */
  missingProfiles: new Set<string>(),
  usersEdit: true,
  /** What the reads around a promotion answer, per table. */
  after: {} as Record<string, { data: unknown; error: { code: string } | null }>,
  /** The eq / or / order calls made on supervisor_position_history. */
  historyCalls: [] as unknown[][],
  rpc: vi.fn(),
  /** What resolveAuditContext returns (the session actor + client hints). */
  auditCtx: {} as { actor: { id?: string | null; email?: string | null; role?: string }; ip: string | null; userAgent: string | null },
  audit: vi.fn(async () => undefined),
  revalidate: vi.fn(),
}))

vi.mock('next/cache', () => ({ revalidatePath: m.revalidate }))
vi.mock('@/lib/auth', () => ({
  requireAdmin: async () => { if (!m.adminOk) throw new Error('Forbidden: admin role required') },
  requireUser: async () => ({ id: 'caller-1' }),
  requireUserEditPermission: async (id: string) => { if (m.editDenied.has(id)) throw new Error('Forbidden') },
}))
vi.mock('@/lib/admin-rbac/require', () => ({
  requireSectionEdit: async (key: string) => {
    m.sectionsAsked.push(key)
    if (m.deniedSections.has(key)) return { ok: false, error: `Read-only access to ${key}` }
    return m.gateResult
  },
}))
vi.mock('@/lib/admin-rbac/access', () => ({
  getAdminAccess: async () => ({}),
  canViewSection: () => true,
  canEditSection: () => m.usersEdit,
}))
vi.mock('@/lib/admin-rbac/sections', () => ({ sectionKeyForPath: () => 'users-section' }))
vi.mock('@/lib/system-actor', () => ({ isSystemActor: (id: string) => id === '00000000-0000-0000-0000-00000000dead' }))
vi.mock('@/lib/rate-limit/wrap', () => ({
  gate: async () => (m.rateAllowed ? { allowed: true } : { allowed: false, retryAfter: 5 }),
  rateLimitError: () => ({ message: 'slow down' }),
}))
vi.mock('@/lib/audit-log', () => ({
  logAuditEvent: m.audit,
  resolveAuditContext: async () => m.auditCtx,
  AUDIT_ACTIONS: {
    employee: { reclassify: 'employee.reclassify' },
    user: { role: { grant: 'user.role.grant', revoke: 'user.role.revoke' } },
  },
}))
vi.mock('@/lib/supabase/admin', () => ({
  createAdminClient: () => ({
    rpc: m.rpc,
    from: () => ({
      select: () => ({
        in: async () => ({ data: [{ id: 'acc-1', email: 'a@example.com' }, { id: 'acc-2', email: 'b@example.com' }], error: null, status: 200 }),
      }),
    }),
  }),
}))
vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({
    from: (table: string) => {
      const b: Record<string, unknown> = {}
      let eqValue: unknown
      const record = (...call: unknown[]) => { if (table === 'supervisor_position_history') m.historyCalls.push(call) }
      for (const f of ['select', 'in', 'is', 'neq', 'limit']) b[f] = () => b
      for (const f of ['or', 'order']) b[f] = (...args: unknown[]) => { record(f, ...args); return b }
      b.eq = (col: string, v: unknown) => { record('eq', col, v); eqValue = v; return b }
      b.maybeSingle = async () => (table in m.after
        ? m.after[table]
        : {
            data: table === 'employees' ? m.employee : table === 'profiles' && !m.missingProfiles.has(eqValue as string) ? { id: eqValue } : null,
            error: null,
          })
      b.then = (resolve: (v: unknown) => unknown) =>
        resolve(m.after[table] ?? { data: [], error: null })
      return b
    },
  }),
}))

import { changeEmployeeRole, demoteSupervisorToGuard, promoteGuardToSupervisor } from '../reclassify'
import { RECLASSIFY_RPC_ARG_KEYS } from '../reclassify-pure'

const rpcOk = (over: Record<string, unknown> = {}) => ({
  data: {
    from_type: 'guard', to_type: 'sa', direction: 'promote', position: 'Security Assistant',
    slots_removed: [], slot_added: null,
    roles: [{ account_id: 'acc-1', before: ['guard'], after: ['guard', 'supervisor', 'sa'] }],
    skipped_accounts: [], ...over,
  },
  error: null,
})

beforeEach(() => {
  vi.clearAllMocks()
  m.gateResult = { ok: true, access: {} }
  m.sectionsAsked = []
  m.deniedSections = new Set()
  m.adminOk = true
  m.rateAllowed = true
  m.usersEdit = true
  m.after = {}
  m.historyCalls = []
  m.editDenied = new Set()
  m.missingProfiles = new Set()
  m.employee = { id: 'emp-1', employee_type: 'guard', user_id: 'acc-1', linked_user_ids: ['acc-2'] }
  m.auditCtx = { actor: { id: 'caller-1', email: 'admin@example.com', role: 'super_admin' }, ip: '203.0.113.7', userAgent: 'vitest-agent' }
  m.rpc.mockResolvedValue(rpcOk())
})

describe('gates', () => {
  it('changeEmployeeRole and demote gate on human-resources, promote on clients', async () => {
    await changeEmployeeRole({ employeeId: 'emp-1', toType: 'sa', reason: 'r', updateLoginAccess: false })
    expect(m.sectionsAsked).toEqual(['human-resources'])
    m.sectionsAsked = []
    m.employee = { ...m.employee!, employee_type: 'sa' }
    m.rpc.mockResolvedValue(rpcOk({ from_type: 'sa', to_type: 'guard', direction: 'demote', roles: [] }))
    await demoteSupervisorToGuard({ employeeId: 'emp-1' })
    expect(m.sectionsAsked).toEqual(['human-resources'])
    m.sectionsAsked = []
    m.employee = { ...m.employee!, employee_type: 'guard' }
    await promoteGuardToSupervisor({ employeeId: 'emp-1', position: 'Security Assistant', reason: 'r' })
    expect(m.sectionsAsked).toEqual(['clients'])
  })

  it('a slot on changeEmployeeRole also needs Clients edit; denied returns fixed text and never reaches the RPC', async () => {
    m.deniedSections = new Set(['clients'])
    const res = await changeEmployeeRole({
      employeeId: 'emp-1', toType: 'supervisor', reason: 'r', updateLoginAccess: false, detachmentId: 'det-1', slotPosition: 'Supervisor',
    })
    expect(res).toEqual({
      error: "Adding someone to a detachment needs edit access to Clients. Change the role without a detachment, then add the slot from the detachment's Supervisors tab.",
    })
    expect(m.rpc).not.toHaveBeenCalled()
  })

  it('a slot with both human-resources and clients allowed asks both and reaches the RPC with the detachment', async () => {
    await changeEmployeeRole({
      employeeId: 'emp-1', toType: 'supervisor', reason: 'r', updateLoginAccess: false, detachmentId: 'det-1', slotPosition: 'Supervisor',
    })
    expect(m.sectionsAsked).toEqual(['human-resources', 'clients'])
    expect(m.rpc.mock.calls[0][1].p_detachment_id).toBe('det-1')
  })

  it('a denied section never reaches the RPC (all three entries)', async () => {
    m.gateResult = { ok: false, error: 'Read-only access for your classification' }
    expect(await changeEmployeeRole({ employeeId: 'emp-1', toType: 'sa', reason: 'r', updateLoginAccess: true }))
      .toEqual({ error: 'Read-only access for your classification' })
    expect(await promoteGuardToSupervisor({ employeeId: 'emp-1', position: 'Security Assistant', reason: 'r' }))
      .toEqual({ error: 'Read-only access for your classification' })
    expect(await demoteSupervisorToGuard({ employeeId: 'emp-1' }))
      .toEqual({ error: 'Read-only access for your classification' })
    expect(m.rpc).not.toHaveBeenCalled()
  })

  it('a non-admin is rejected before any section check or write', async () => {
    m.adminOk = false
    await expect(changeEmployeeRole({ employeeId: 'emp-1', toType: 'sa', reason: 'r', updateLoginAccess: true })).rejects.toThrow('Forbidden')
    await expect(promoteGuardToSupervisor({ employeeId: 'emp-1', position: 'Security Assistant', reason: 'r' })).rejects.toThrow('Forbidden')
    await expect(demoteSupervisorToGuard({ employeeId: 'emp-1' })).rejects.toThrow('Forbidden')
    expect(m.sectionsAsked).toEqual([])
    expect(m.rpc).not.toHaveBeenCalled()
  })

  it('is rate limited', async () => {
    m.rateAllowed = false
    expect(await changeEmployeeRole({ employeeId: 'emp-1', toType: 'sa', reason: 'r', updateLoginAccess: false })).toEqual({ error: 'slow down' })
    expect(m.rpc).not.toHaveBeenCalled()
  })
})

describe('login accounts', () => {
  it('passes only the accounts re-read from the employee row, ignoring anything the client sends', async () => {
    await changeEmployeeRole({
      employeeId: 'emp-1', toType: 'sa', reason: 'r', updateLoginAccess: true,
      // forged field: not part of the input type, must never reach the RPC
      ...({ accountIds: ['attacker-1'] } as object),
    })
    expect(m.rpc).toHaveBeenCalledTimes(1)
    const args = m.rpc.mock.calls[0][1]
    expect(args.p_update_login_account_ids).toEqual(['acc-1', 'acc-2'])
    expect(args.p_expected_type).toBe('guard')
    expect(args.p_changed_by).toBe('caller-1')
  })

  it('checkbox off passes no account ids', async () => {
    await changeEmployeeRole({ employeeId: 'emp-1', toType: 'sa', reason: 'r', updateLoginAccess: false })
    expect(m.rpc.mock.calls[0][1].p_update_login_account_ids).toEqual([])
  })

  it('skips a protected account and the system actor, with reasons', async () => {
    m.employee = { ...m.employee!, linked_user_ids: ['acc-2', SYSTEM_ACTOR] }
    m.editDenied = new Set(['acc-2'])
    const res = await changeEmployeeRole({ employeeId: 'emp-1', toType: 'sa', reason: 'r', updateLoginAccess: true })
    expect(m.rpc.mock.calls[0][1].p_update_login_account_ids).toEqual(['acc-1'])
    if (!('ok' in res)) throw new Error('expected ok')
    const skipped = res.data.accounts.filter((a) => a.status === 'skipped')
    expect(skipped.map((a) => [a.accountId, a.reason])).toEqual([['acc-2', 'protected_account'], [SYSTEM_ACTOR, 'system_account']])
  })

  it('R1-F4: an orphaned linked account (no profile row) is reported as no_profile, not as an admin account', async () => {
    m.editDenied = new Set(['acc-2'])
    m.missingProfiles = new Set(['acc-2'])
    const res = await changeEmployeeRole({ employeeId: 'emp-1', toType: 'sa', reason: 'r', updateLoginAccess: true })
    expect(m.rpc.mock.calls[0][1].p_update_login_account_ids).toEqual(['acc-1'])
    if (!('ok' in res)) throw new Error('expected ok')
    expect(res.data.accounts.filter((a) => a.status === 'skipped').map((a) => [a.accountId, a.reason])).toEqual([['acc-2', 'no_profile']])
    expect(m.rpc.mock.calls[0][1].p_audit.app_skipped_accounts).toEqual([{ account_id: 'acc-2', reason: 'no_profile' }])
  })

  it('F9: without edit on the Manage Users section the reclassify proceeds and every login update is skipped', async () => {
    m.usersEdit = false
    m.rpc.mockResolvedValue(rpcOk({ roles: [] }))
    const res = await changeEmployeeRole({ employeeId: 'emp-1', toType: 'sa', reason: 'r', updateLoginAccess: true })
    expect(m.rpc.mock.calls[0][1].p_update_login_account_ids).toEqual([])
    if (!('ok' in res)) throw new Error('expected ok')
    expect(res.data.accounts.map((a) => a.reason)).toEqual(['no_users_permission', 'no_users_permission'])
  })

  it('reports the RPC\'s own skipped accounts', async () => {
    m.rpc.mockResolvedValue(rpcOk({
      roles: [{ account_id: 'acc-1', before: ['guard'], after: ['guard', 'supervisor', 'sa'] }],
      skipped_accounts: [{ account_id: 'acc-2', reason: 'linked_to_other_employee' }],
    }))
    const res = await changeEmployeeRole({ employeeId: 'emp-1', toType: 'sa', reason: 'r', updateLoginAccess: true })
    if (!('ok' in res)) throw new Error('expected ok')
    expect(res.data.accounts).toEqual([
      expect.objectContaining({ accountId: 'acc-1', status: 'updated', email: 'a@example.com' }),
      expect.objectContaining({ accountId: 'acc-2', status: 'skipped', reason: 'linked_to_other_employee' }),
    ])
  })
})

describe('the call and its refusals', () => {
  // Failure caught: another editor's shift, saved right after the promotion, being taken as what the promoter saw and overwritten.
  it('Supervisors-tab promote writes the slot with the promotion for a supervisor position and returns what the second step expects', async () => {
    vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-03-04T20:00:00Z') }) // 2026-03-05 in Manila
    m.after = {
      supervisor_profiles: { data: { start_date: '2024-02-01' }, error: null },
      detachment_supervisors: { data: { position: 'Detachment Commander', shift: 'NS', promotion_order_label: null }, error: null },
      supervisor_position_history: { data: { started_on: '2026-03-05' }, error: null },
    }
    const res = await promoteGuardToSupervisor({ employeeId: 'emp-1', position: 'Detachment Commander', detachmentId: 'det-1', reason: ' x ' })
    vi.useRealTimers()
    const a = m.rpc.mock.calls[0][1]
    expect([a.p_to_type, a.p_detachment_id, a.p_slot_position, a.p_context_detachment_id]).toEqual(['supervisor', 'det-1', 'Detachment Commander', null])
    expect(a.p_reason).toBe('x')
    expect(a.p_update_login_account_ids).toEqual([])
    expect(res).toHaveProperty('data.expected', {
      assigned: true, position: 'Detachment Commander', shift: null, promotion_order_label: null,
      position_since: '2026-03-05', supervisor_since: '2024-02-01',
    })
  })

  // Failure caught: the role change committing without the list row, leaving a promoted person off the list.
  it('writes a Security Assistant onto the list with the promotion, asking nothing about the list first', async () => {
    vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-03-04T20:00:00Z') }) // 2026-03-05 in Manila
    m.after = { detachment_supervisors: { data: null, error: { code: '57014' } } } // a list read would fail the call
    const res = await promoteGuardToSupervisor({ employeeId: 'emp-1', position: 'Security Assistant', detachmentId: 'det-1', reason: 'x' })
    vi.useRealTimers()
    const a = m.rpc.mock.calls[0][1]
    expect([a.p_to_type, a.p_detachment_id, a.p_slot_position, a.p_context_detachment_id]).toEqual(['sa', 'det-1', null, null])
    expect(res).toHaveProperty('data.expected', {
      assigned: true, position: 'Security Assistant', shift: null, promotion_order_label: null,
      position_since: '2026-03-05', supervisor_since: null,
    })
  })

  // Failure caught: the database refusing a second Security Assistant and the dialog being told anything else.
  it('answers a refused second Security Assistant with its own text', async () => {
    m.rpc.mockResolvedValue({ data: null, error: { code: 'P0001', message: 'reclassify_sa_conflict: that store already has a Security Assistant' } })
    expect(await promoteGuardToSupervisor({ employeeId: 'emp-1', position: 'Security Assistant', detachmentId: 'det-1', reason: 'x' }))
      .toEqual({ error: 'That store already has a Security Assistant. Pick another detachment, or remove the current one first.' })
  })

  // Failure caught: a demotion and a promotion on one day continue the old period, and the second step was refused because it expected today (issue 777).
  it('expects the start of the period the promotion continues, and says that it continues one', async () => {
    vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-03-04T20:00:00Z') }) // 2026-03-05 in Manila
    m.after = { supervisor_position_history: { data: { started_on: '2025-01-10' }, error: null } }
    const res = await promoteGuardToSupervisor({ employeeId: 'emp-1', position: 'Supervisor', detachmentId: 'det-1', reason: 'x' })
    vi.useRealTimers()
    expect(res).toHaveProperty('data.expected.position_since', '2025-01-10')
    expect(res).toHaveProperty('data.periodKept', true)
    // Failure caught: an old closed period, or another site's or position's period, being taken as the one that continues.
    expect(m.historyCalls).toEqual(expect.arrayContaining([
      ['eq', 'employee_id', 'emp-1'], ['eq', 'detachment_id', 'det-1'], ['eq', 'position', 'Supervisor'], ['eq', 'merged_away', false],
      ['or', 'ended_on.is.null,ended_on.eq.2026-03-05'],
    ]))
    expect(m.historyCalls.find(([f]) => f === 'order')).toEqual(['order', 'ended_on', { ascending: false, nullsFirst: true }])
  })

  it('a continued period with no known start expects no date, not today', async () => {
    m.after = { supervisor_position_history: { data: { started_on: null }, error: null } }
    const res = await promoteGuardToSupervisor({ employeeId: 'emp-1', position: 'Supervisor', detachmentId: 'det-1', reason: 'x' })
    expect(res).toHaveProperty('data.expected.position_since', null)
    expect(res).toHaveProperty('data.periodKept', true)
  })

  it('a failed position history read still promotes, with nothing to expect', async () => {
    m.after = { supervisor_position_history: { data: null, error: { code: '57014' } } }
    const res = await promoteGuardToSupervisor({ employeeId: 'emp-1', position: 'Supervisor', detachmentId: 'det-1', reason: 'x' })
    expect(res).toHaveProperty('ok', true)
    expect(res).toHaveProperty('data.expected', null)
  })

  it('a failed "Supervisor since" read still promotes, with nothing to expect', async () => {
    m.after = { supervisor_profiles: { data: null, error: { code: '57014' } } }
    const res = await promoteGuardToSupervisor({ employeeId: 'emp-1', position: 'Supervisor', detachmentId: 'det-1', reason: 'x' })
    expect(res).toHaveProperty('ok', true)
    expect(res).toHaveProperty('data.expected', null)
  })

  it('profile change sends the optional slot', async () => {
    await changeEmployeeRole({ employeeId: 'emp-1', toType: 'supervisor', reason: 'r', updateLoginAccess: false, detachmentId: 'det-1', slotPosition: 'Supervisor' })
    const a = m.rpc.mock.calls[0][1]
    expect(a.p_detachment_id).toBe('det-1')
    expect(a.p_slot_position).toBe('Supervisor')
  })

  it('refuses a promotion without a reason on both doors', async () => {
    const refused = { error: 'Give a reason for this change.' }
    expect(await changeEmployeeRole({ employeeId: 'emp-1', toType: 'supervisor', reason: '  ', updateLoginAccess: false })).toEqual(refused)
    expect(await promoteGuardToSupervisor({ employeeId: 'emp-1', position: 'Supervisor', detachmentId: 'det-1' })).toEqual(refused)
    expect(m.rpc).not.toHaveBeenCalled()
  })

  it('requires a reason for a demotion or lateral move on the profile', async () => {
    m.employee = { ...m.employee!, employee_type: 'sa' }
    expect(await changeEmployeeRole({ employeeId: 'emp-1', toType: 'guard', updateLoginAccess: false })).toHaveProperty('error')
    expect(await changeEmployeeRole({ employeeId: 'emp-1', toType: 'supervisor', updateLoginAccess: false })).toHaveProperty('error')
    expect(m.rpc).not.toHaveBeenCalled()
    expect(await changeEmployeeRole({ employeeId: 'emp-1', toType: 'guard', reason: 'r', updateLoginAccess: false })).toHaveProperty('ok', true)
  })

  it('refuses an office record and the wrong type for the legacy entries without calling the RPC', async () => {
    m.employee = { ...m.employee!, employee_type: 'office' }
    expect(await changeEmployeeRole({ employeeId: 'emp-1', toType: 'guard', reason: 'r', updateLoginAccess: false })).toHaveProperty('error')
    m.employee = { ...m.employee!, employee_type: 'sa' }
    expect(await promoteGuardToSupervisor({ employeeId: 'emp-1', position: 'Security Assistant', reason: 'r' })).toEqual({ error: 'Only a guard can be promoted.' })
    m.employee = { ...m.employee!, employee_type: 'guard' }
    expect(await demoteSupervisorToGuard({ employeeId: 'emp-1' })).toEqual({ error: 'Only a supervisor or SA can be demoted to guard.' })
    expect(m.rpc).not.toHaveBeenCalled()
  })

  it('employee not found', async () => {
    m.employee = null
    expect(await changeEmployeeRole({ employeeId: 'emp-1', toType: 'sa', reason: 'r', updateLoginAccess: false })).toEqual({ error: 'Employee not found.' })
  })

  const prefixes = [
    'not_found', 'stale', 'unsupported', 'terminal_status', 'detachment_not_found', 'detachment_terminated',
    'slot_title_required', 'slot_title_invalid', 'slot_not_allowed', 'sa_conflict', 'update_failed', 'bad_audit',
  ]
  it.each(prefixes)('maps reclassify_%s to fixed text, never the exception text', async (prefix) => {
    m.rpc.mockResolvedValue({ data: null, error: { code: 'P0001', message: `reclassify_${prefix}: row 123 secret` } })
    const res = await changeEmployeeRole({ employeeId: 'emp-1', toType: 'sa', reason: 'r', updateLoginAccess: false })
    expect(res).toHaveProperty('error')
    expect((res as { error: string }).error).not.toMatch(/secret|reclassify_/)
    expect(m.audit).not.toHaveBeenCalled()
  })

  it('maps a deadlock (40P01) to the retry text', async () => {
    m.rpc.mockResolvedValue({ data: null, error: { code: '40P01', message: 'deadlock detected' } })
    const res = await changeEmployeeRole({ employeeId: 'emp-1', toType: 'sa', reason: 'r', updateLoginAccess: false })
    expect((res as { error: string }).error).toMatch(/try again in a moment/i)
  })

  it('a thrown RPC call gives the fixed failure text', async () => {
    m.rpc.mockRejectedValue(new Error('network down: secret'))
    const res = await changeEmployeeRole({ employeeId: 'emp-1', toType: 'sa', reason: 'r', updateLoginAccess: false })
    expect((res as { error: string }).error).not.toMatch(/secret/)
  })

  // postgrest-js does not throw when the connection drops after the RPC commits: it RESOLVES a code-less error with status 0.
  describe('unknown commit state (house rule S)', () => {
    const UNCONFIRMED = 'Could not confirm the role change. Reload the page to see the current role.'

    it('a resolved code-less status-0 error returns the unconfirmed text with uncertain, revalidates, and writes no app-side audit (the RPC rows commit with the change)', async () => {
      m.rpc.mockResolvedValue({ data: null, error: { code: '', message: 'TypeError: fetch failed' }, status: 0 })
      const res = await changeEmployeeRole({
        employeeId: 'emp-1', toType: 'sa', reason: 'r', updateLoginAccess: true, detachmentId: 'det-1', slotPosition: 'Security Assistant',
      })
      expect(res).toEqual({ error: UNCONFIRMED, uncertain: true })
      expect((res as { error: string }).error).not.toMatch(/nothing was changed/i)
      expect(m.audit).not.toHaveBeenCalled()
      expect(m.revalidate.mock.calls.map((c) => c[0] as string).sort()).toEqual([
        '/dashboard/admin/clients/detachments/det-1',
        '/dashboard/admin/human-resources/employees/emp-1',
        '/dashboard/admin/human-resources/supervisors',
        '/dashboard/admin/users',
      ])
    })

    it('the Supervisors-tab entry does not revalidate the employee page', async () => {
      m.rpc.mockResolvedValue({ data: null, error: { code: '', message: 'TypeError: fetch failed' }, status: 0 })
      await promoteGuardToSupervisor({ employeeId: 'emp-1', position: 'Security Assistant', reason: 'r', detachmentId: 'det-1' })
      expect(m.revalidate.mock.calls.map((c) => c[0] as string).sort()).toEqual([
        '/dashboard/admin/clients/detachments/det-1',
        '/dashboard/admin/human-resources/supervisors',
      ])
    })

    it('a thrown RPC call returns the same unconfirmed result, revalidates, and writes no app-side audit', async () => {
      m.rpc.mockRejectedValue(new Error('network down: secret'))
      const res = await changeEmployeeRole({ employeeId: 'emp-1', toType: 'sa', reason: 'r', updateLoginAccess: false })
      expect(res).toEqual({ error: UNCONFIRMED, uncertain: true })
      expect(m.audit).not.toHaveBeenCalled()
      expect(m.revalidate).toHaveBeenCalled()
    })

    it('a definite refusal (real SQLSTATE) keeps its text, is not uncertain and does not revalidate', async () => {
      m.rpc.mockResolvedValue({ data: null, error: { code: 'P0001', message: 'reclassify_stale: x' }, status: 400 })
      const res = await changeEmployeeRole({ employeeId: 'emp-1', toType: 'sa', reason: 'r', updateLoginAccess: false })
      expect(res).not.toHaveProperty('uncertain')
      expect((res as { error: string }).error).toMatch(/changed since you opened/)
      expect(m.revalidate).not.toHaveBeenCalled()
    })
  })
})

describe('audit (written by the RPC from p_audit) and revalidation', () => {
  it('sends exactly the ten RPC keys, none undefined, so PostgREST matches the audit-writing overload', async () => {
    await changeEmployeeRole({ employeeId: 'emp-1', toType: 'sa', reason: 'r', updateLoginAccess: false })
    const args = m.rpc.mock.calls[0][1] as Record<string, unknown>
    expect(Object.keys(args).sort()).toEqual([...RECLASSIFY_RPC_ARG_KEYS].sort())
    expect(Object.keys(args)).toHaveLength(10)
    expect(Object.values(args).filter((v) => v === undefined)).toEqual([])
    // JSON drops undefined: the wire body must still carry all ten names.
    expect(Object.keys(JSON.parse(JSON.stringify(args)))).toHaveLength(10)
  })

  it('the optional args go as null, not undefined', async () => {
    await promoteGuardToSupervisor({ employeeId: 'emp-1', position: 'Security Assistant', reason: 'r' })
    const a = m.rpc.mock.calls[0][1]
    expect([a.p_reason, a.p_detachment_id, a.p_slot_position, a.p_context_detachment_id]).toEqual(['r', null, null, null])
  })

  it('p_audit carries the session actor, client hints, the login flag and the app-skipped accounts (projected)', async () => {
    m.editDenied = new Set(['acc-2'])
    await changeEmployeeRole({ employeeId: 'emp-1', toType: 'sa', reason: 'r', updateLoginAccess: true })
    expect(m.rpc.mock.calls[0][1].p_audit).toEqual({
      actor_email: 'admin@example.com',
      actor_role: 'super_admin',
      ip: '203.0.113.7',
      user_agent: 'vitest-agent',
      login_update_requested: true,
      app_skipped_accounts: [{ account_id: 'acc-2', reason: 'protected_account' }],
    })
  })

  it('p_audit says login_update_requested false and no skipped accounts when the checkbox is off; missing hints go as null', async () => {
    m.auditCtx = { actor: { id: 'caller-1', role: 'admin' }, ip: null, userAgent: null }
    await changeEmployeeRole({ employeeId: 'emp-1', toType: 'sa', reason: 'r', updateLoginAccess: false })
    expect(m.rpc.mock.calls[0][1].p_audit).toEqual({
      actor_email: null, actor_role: 'admin', ip: null, user_agent: null,
      login_update_requested: false, app_skipped_accounts: [],
    })
  })

  it('a successful promote writes NO app-side audit row (the RPC wrote them) and still returns the result', async () => {
    m.rpc.mockResolvedValue(rpcOk({ skipped_accounts: [{ account_id: 'acc-2', reason: 'account_deactivated' }] }))
    const res = await changeEmployeeRole({ employeeId: 'emp-1', toType: 'sa', reason: 'r', updateLoginAccess: true })
    expect(m.audit).not.toHaveBeenCalled()
    if (!('ok' in res)) throw new Error('expected ok')
    expect(res.data.accounts.map((a) => [a.accountId, a.status])).toEqual([['acc-1', 'updated'], ['acc-2', 'skipped']])
  })

  it('a demotion that removes roles writes no app-side audit either and sends the login flag', async () => {
    m.employee = { ...m.employee!, employee_type: 'sa' }
    m.rpc.mockResolvedValue(rpcOk({
      from_type: 'sa', to_type: 'guard', direction: 'demote',
      roles: [{ account_id: 'acc-1', before: ['guard', 'supervisor', 'sa'], after: ['guard'] }],
    }))
    await changeEmployeeRole({ employeeId: 'emp-1', toType: 'guard', reason: 'moved', updateLoginAccess: true })
    expect(m.audit).not.toHaveBeenCalled()
    expect(m.rpc.mock.calls[0][1].p_audit.login_update_requested).toBe(true)
  })

  it.each([
    ['an anonymous actor (a failed session read)', { actor: { role: 'anonymous' } }],
    ['the system actor', { actor: { id: 'caller-1', role: 'system' } }],
    ['an actor with no role', { actor: { id: 'caller-1' } }],
    ['an actor whose id is not the caller', { actor: { id: 'someone-else', role: 'admin' } }],
    ['an actor with no id', { actor: { role: 'admin' } }],
  ])('refuses %s before the RPC, with the definite failed text', async (_name, ctx) => {
    m.auditCtx = { ip: null, userAgent: null, ...ctx }
    const res = await changeEmployeeRole({ employeeId: 'emp-1', toType: 'sa', reason: 'r', updateLoginAccess: true })
    expect(res).toEqual({
      error: 'Could not change the role, and nothing was changed. Try again, and tell an administrator if it keeps failing.',
    })
    expect(res).not.toHaveProperty('uncertain')
    expect(m.rpc).not.toHaveBeenCalled()
    expect(m.revalidate).not.toHaveBeenCalled()
    expect(m.audit).not.toHaveBeenCalled()
  })

  it('reclassify_bad_audit from the RPC is a definite refusal with the generic failed text', async () => {
    m.rpc.mockResolvedValue({ data: null, error: { code: 'P0001', message: 'reclassify_bad_audit' }, status: 400 })
    const res = await changeEmployeeRole({ employeeId: 'emp-1', toType: 'sa', reason: 'r', updateLoginAccess: false })
    expect(res).not.toHaveProperty('uncertain')
    expect((res as { error: string }).error).toMatch(/nothing was changed/)
    expect(m.revalidate).not.toHaveBeenCalled()
  })

  it('logs only the fixed reclassify_* token (never the message) when the RPC fails', async () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    m.rpc.mockResolvedValue({ data: null, error: { code: 'P0001', message: 'reclassify_bad_audit' }, status: 400 })
    await changeEmployeeRole({ employeeId: 'emp-1', toType: 'sa', reason: 'r', updateLoginAccess: false })
    m.rpc.mockResolvedValue({ data: null, error: { code: 'P0001', message: 'reclassify_surprise: Maria Santos' }, status: 400 })
    await changeEmployeeRole({ employeeId: 'emp-1', toType: 'sa', reason: 'r', updateLoginAccess: false })
    const logged = spy.mock.calls.filter((c) => c[0] === '[reclassify] rpc failed').map((c) => c[1])
    spy.mockRestore()
    expect(logged).toEqual([
      { employeeId: 'emp-1', code: 'P0001', kind: 'reclassify_bad_audit' },
      { employeeId: 'emp-1', code: 'P0001', kind: null },
    ])
  })

  it('revalidates profile, supervisors, users and every touched detachment once each', async () => {
    m.rpc.mockResolvedValue(rpcOk({
      slots_removed: [{ detachment_id: 'det-old', position: 'Supervisor' }],
      slot_added: { detachment_id: 'det-new', position: 'Security Assistant' },
    }))
    await changeEmployeeRole({ employeeId: 'emp-1', toType: 'sa', reason: 'r', updateLoginAccess: true, detachmentId: 'det-new' })
    const paths = m.revalidate.mock.calls.map((c) => c[0] as string).sort()
    expect(paths).toEqual([
      '/dashboard/admin/clients/detachments/det-new',
      '/dashboard/admin/clients/detachments/det-old',
      '/dashboard/admin/human-resources/employees/emp-1',
      '/dashboard/admin/human-resources/supervisors',
      '/dashboard/admin/users',
    ])
  })
})
