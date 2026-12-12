// setCoverupReview (cover-up pay status): admin + reports-admin edit, and never
// on a cover-up that belongs to the caller's OWN SA record. Ownership is derived
// from the dtr entry itself (dtr_entries.guard_id = the SA's employees.id), not
// from the client-supplied payrollDmcId. The real lib/admin-rbac/require.ts runs;
// only the access snapshot is mocked.
import { describe, it, expect, vi, beforeEach } from 'vitest'

vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))
const logAuditEvent = vi.fn(async (..._a: unknown[]) => {})
vi.mock('@/lib/audit-log', () => ({ logAuditEvent: (...a: unknown[]) => logAuditEvent(...a), AUDIT_ACTIONS: { sa_payroll: { coverup_reviewed: 'c' } } }))
vi.mock('@/lib/sa-payroll/ledger-loader', () => ({ loadSaPayrollLedger: vi.fn() }))
vi.mock('@/lib/sa-payroll/dmc-write-authority', () => ({ authorizeDmcSubmit: vi.fn() }))

type Access = {
  userId: string; roles: string[]; isSuperAdmin: boolean; isDepartmentManager: boolean; isAdmin: boolean
  classifications: string[]; isActive: boolean; managerClassifications: string[]; restrictions: Set<string>
}
const mk = (o: Partial<Access>): Access => ({
  userId: 'user-1', roles: [], isSuperAdmin: false, isDepartmentManager: false, isAdmin: false,
  classifications: [], isActive: true, managerClassifications: [], restrictions: new Set(), ...o,
})
let access: Access | null
vi.mock('@/lib/admin-rbac/access', async (orig) => ({
  ...(await orig<typeof import('@/lib/admin-rbac/access')>()),
  getAdminAccess: vi.fn(async () => access),
}))

type Own = { ok: true; ids: Set<string> } | { ok: false }
let own: Own
vi.mock('@/lib/sa-payroll/own-employees', async (orig) => ({
  ...(await orig<typeof import('@/lib/sa-payroll/own-employees')>()),
  loadOwnEmployeeIds: vi.fn(async () => own),
}))

let hasAdmin = true
let dtrResult: { data: { guard_id: string | null } | null; error: { message: string } | null }
vi.mock('@/lib/supabase/admin', () => ({
  hasAdminClient: vi.fn(() => hasAdmin),
  createAdminClient: vi.fn(() => ({
    from: vi.fn(() => ({ select: vi.fn(() => ({ eq: vi.fn(() => ({ maybeSingle: vi.fn(async () => dtrResult) })) })) })),
  })),
}))

const upserts: unknown[] = []
let upsertError: { message: string } | null = null
vi.mock('@/lib/supabase/server', () => ({
  createClient: vi.fn(async () => ({
    auth: { getUser: vi.fn(async () => ({ data: { user: { id: 'user-1' } } })) },
    from: vi.fn(() => ({
      // pre-fix the action read the caller's role off profiles
      select: vi.fn(() => ({ eq: vi.fn(() => ({ single: vi.fn(async () => ({ data: { roles: access?.roles ?? [] } })) })) })),
      upsert: vi.fn(async (row: unknown) => { upserts.push(row); return { error: upsertError } }),
    })),
  })),
}))

import { setCoverupReview } from '@/app/dashboard/reports/securityassistant/payroll/actions'

const SUPERVISOR = mk({ roles: ['supervisor', 'security_assistant'] })
const ADMIN_EDIT = mk({ roles: ['admin'], isAdmin: true, classifications: ['operations'] })
const ADMIN_READONLY = mk({
  roles: ['admin'], isAdmin: true, classifications: ['accounting'],
  restrictions: new Set(['accounting:reports-admin:write']),
})
const input = { dtrEntryId: 'dtr-1', payStatus: 'needs_adjustment' as const, notes: 'check', payrollDmcId: 'dmc-2', scopeKey: 'det-1|store-1' }

describe('setCoverupReview authz', () => {
  beforeEach(() => {
    upserts.length = 0; logAuditEvent.mockClear(); upsertError = null
    access = ADMIN_EDIT
    own = { ok: true, ids: new Set(['emp-1']) }
    hasAdmin = true
    dtrResult = { data: { guard_id: 'emp-2' }, error: null }
  })

  it('refuses a non-admin supervisor', async () => {
    access = SUPERVISOR
    expect((await setCoverupReview(input)).error).toBeTruthy()
    expect(upserts).toHaveLength(0)
  })

  it('refuses an admin without reports-admin edit', async () => {
    access = ADMIN_READONLY
    expect((await setCoverupReview(input)).error).toBeTruthy()
    expect(upserts).toHaveLength(0)
  })

  it("refuses a cover-up on the admin's OWN SA record", async () => {
    dtrResult = { data: { guard_id: 'emp-1' }, error: null }
    expect((await setCoverupReview(input)).error).toMatch(/own/i)
    expect(upserts).toHaveLength(0)
  })

  it('a foreign payrollDmcId cannot launder an own cover-up (ownership comes from the dtr entry)', async () => {
    dtrResult = { data: { guard_id: 'emp-1' }, error: null }
    expect((await setCoverupReview({ ...input, payrollDmcId: 'someone-elses-dmc' })).error).toMatch(/own/i)
    expect((await setCoverupReview({ dtrEntryId: 'dtr-1', payStatus: 'resolved', notes: '', scopeKey: 'det-1|store-1' })).error).toMatch(/own/i)
    expect(upserts).toHaveLength(0)
  })

  it('also refuses an alias record of the admin (own id set holds primary + aliases)', async () => {
    own = { ok: true, ids: new Set(['emp-1', 'emp-9']) }
    dtrResult = { data: { guard_id: 'emp-9' }, error: null }
    expect((await setCoverupReview(input)).error).toMatch(/own/i)
    expect(upserts).toHaveLength(0)
  })

  it("allows another SA's cover-up for an admin with edit, and audits it", async () => {
    expect(await setCoverupReview(input)).toEqual({ ok: true })
    expect(upserts).toHaveLength(1)
    expect(upserts[0]).toMatchObject({ dtr_entry_id: 'dtr-1', pay_status: 'needs_adjustment', noted_by: 'user-1' })
    expect(logAuditEvent).toHaveBeenCalledTimes(1)
  })

  // #2947 R3-B1: the post + store the admin opened the cover-up at rides on the write (the review trigger compares it with the cell's current scope under its lock)
  it('writes the scope the admin opened the cover-up at', async () => {
    await setCoverupReview(input)
    expect(upserts[0]).toMatchObject({ reviewed_scope: 'det-1|store-1' })
  })

  // #2947 R4-B1: a save that omits the scope (an old page bundle, a hand-made call) would be stored as "not checked" and attach the review to whatever duty the cell now is
  it('refuses a save that carries no scope, before any write', async () => {
    const { scopeKey: _omitted, ...noScope } = input
    // #2947 R5-B2: a truthy non-string (Infinity, an invalid Date) is serialized to null at the upsert: the trigger would read it as "not checked"
    for (const bad of [noScope, { ...noScope, scopeKey: '' }, { ...noScope, scopeKey: Infinity }, { ...noScope, scopeKey: -Infinity }, { ...noScope, scopeKey: new Date('x') }, { ...noScope, scopeKey: 7 }] as unknown as Array<typeof input>) {
      expect((await setCoverupReview(bad)).error).toMatch(/Reload/)
    }
    expect(upserts).toHaveLength(0)
    expect(logAuditEvent).not.toHaveBeenCalled()
  })

  it('tells the admin to reload when the database refuses a review of a cell that moved', async () => {
    upsertError = { message: 'sa_coverup_review_cell_changed' }
    const res = await setCoverupReview({ ...input, scopeKey: 'det-1|store-1' })
    expect(res.error).toMatch(/Reload/)
    expect(logAuditEvent).not.toHaveBeenCalled()
  })

  it('fails closed when the own-record lookup errors', async () => {
    own = { ok: false }
    expect((await setCoverupReview(input)).error).toMatch(/Could not confirm/)
    expect(upserts).toHaveLength(0)
  })

  it('fails closed when the dtr entry cannot be read', async () => {
    dtrResult = { data: null, error: { message: 'boom' } }
    expect((await setCoverupReview(input)).error).toBeTruthy()
    expect(upserts).toHaveLength(0)
  })

  it('fails closed when the dtr entry does not exist or has no guard', async () => {
    dtrResult = { data: null, error: null }
    expect((await setCoverupReview(input)).error).toBeTruthy()
    dtrResult = { data: { guard_id: null }, error: null }
    expect((await setCoverupReview(input)).error).toBeTruthy()
    expect(upserts).toHaveLength(0)
  })

  it('fails closed when the service-role client is unavailable', async () => {
    hasAdmin = false
    expect((await setCoverupReview(input)).error).toBeTruthy()
    expect(upserts).toHaveLength(0)
  })

  it('still rejects an unknown pay status', async () => {
    expect((await setCoverupReview({ ...input, payStatus: 'bogus' as never })).error).toMatch(/Unknown pay status/)
    expect(upserts).toHaveLength(0)
  })
})
