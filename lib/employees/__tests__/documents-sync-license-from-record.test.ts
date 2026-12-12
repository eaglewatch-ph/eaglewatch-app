import { describe, expect, it, vi, beforeEach } from 'vitest'

// syncLicenseFromRecord: gates, the exact RPC payload (record CAS + licence CAS), error mapping (fixed text only, never
// the database's own), the audit event and the no-op result. The SQL side is the pgTAP / sql-arms proofs.
vi.mock('server-only', () => ({}))

const h = vi.hoisted(() => ({
  gateResult: { ok: true, userId: 'user-1' } as { ok: boolean; userId?: string; error?: string },
  limit: { allowed: true } as { allowed: boolean },
  rpc: vi.fn(),
  canView: true,
  licenseRead: { data: { license_expiry_date: '2027-03-01' } as unknown, error: null as unknown },
  audit: vi.fn(async (..._a: unknown[]) => {}),
}))

vi.mock('@/lib/supabase/server', () => ({ createClient: async () => ({}) }))
vi.mock('@/lib/admin-rbac/access', () => ({ getAdminAccess: async () => ({}), canViewSection: () => h.canView }))
vi.mock('@/lib/admin-rbac/document-edit', () => ({ requireDocumentEdit: async () => h.gateResult }))
vi.mock('@/lib/auth', () => ({ requireAdmin: async () => ({}) }))
vi.mock('@/lib/audit-log', () => ({ logAuditEvent: (...a: unknown[]) => h.audit(...a) }))
vi.mock('@/lib/rate-limit/wrap', () => ({ gate: async () => h.limit, rateLimitError: () => new Error('limited') }))
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: () => ({
    rpc: h.rpc,
    storage: { from: () => ({}) },
    from: () => { const q: any = { select: () => q, eq: () => q, maybeSingle: async () => h.licenseRead }; return q },
  }),
}))

import { syncLicenseFromRecord, getEmployeeLicenseState } from '../documents'

const LICENSE_CHANGED = 'The licence expiry on file changed since you opened this (an import or a renewal) — reload and try again.'
const RECORD_CHANGED = 'This record changed since you opened it. Refresh and try again.'
const RETRY = 'Could not sync the licence expiry — try again.'
const MAYBE = 'Sync failed — check your connection and try again. It may already be synced.'

const input = { employeeId: 'emp-1', recordId: 'rec-1', recordExpiry: '2029-03-01', expectedLicenseExpiry: '2026-03-01' as string | null }

beforeEach(() => {
  vi.clearAllMocks()
  h.gateResult = { ok: true, userId: 'user-1' }
  h.limit = { allowed: true }
  h.canView = true
  h.licenseRead = { data: { license_expiry_date: '2027-03-01' }, error: null }
  h.rpc.mockResolvedValue({ data: { synced: true, events: 1 }, error: null, status: 200 })
})

describe('syncLicenseFromRecord', () => {
  it('a caller without edit rights gets the gate answer and nothing is written', async () => {
    h.gateResult = { ok: false, error: 'Read-only access for your classification' }
    expect(await syncLicenseFromRecord(input)).toEqual({ ok: false, error: 'Read-only access for your classification' })
    expect(h.rpc).not.toHaveBeenCalled()
    expect(h.audit).not.toHaveBeenCalled()
  })

  it('rate-limited: refused before the write', async () => {
    h.limit = { allowed: false }
    const res = await syncLicenseFromRecord(input)
    expect(res.ok).toBe(false)
    expect(h.rpc).not.toHaveBeenCalled()
  })

  it.each([
    ['no record id', { ...input, recordId: '' }],
    ['a malformed record expiry', { ...input, recordExpiry: '01/03/2029' }],
    ['a malformed licence baseline', { ...input, expectedLicenseExpiry: 'yesterday' }],
    ['an absent licence baseline', { ...input, expectedLicenseExpiry: undefined as unknown as null }],
  ])('invalid input (%s): refused without calling the database', async (_n, bad) => {
    const res = await syncLicenseFromRecord(bad)
    expect(res.ok).toBe(false)
    expect(h.rpc).not.toHaveBeenCalled()
  })

  it('sends the record CAS and the licence CAS to the writer, audits ids only, and reports synced', async () => {
    expect(await syncLicenseFromRecord(input)).toEqual({ ok: true, data: { synced: true } })
    expect(h.rpc).toHaveBeenCalledTimes(1)
    expect(h.rpc).toHaveBeenCalledWith('doc201_manual_license_write', {
      p: {
        employee_id: 'emp-1', expiry_date: '2029-03-01',
        prev_license: { expiry_date: '2026-03-01' },
        source_record: { id: 'rec-1', expiry_date: '2029-03-01' },
      },
    })
    expect(h.audit).toHaveBeenCalledWith({
      action: 'doc201.license_sync_from_record', resourceType: 'employee_document_records', resourceId: 'rec-1',
      metadata: { employee_id: 'emp-1', synced: true },
    })
  })

  it('a NULL licence on file is a real baseline (JSON null, key present)', async () => {
    await syncLicenseFromRecord({ ...input, expectedLicenseExpiry: null })
    expect((h.rpc.mock.calls[0][1] as any).p.prev_license).toEqual({ expiry_date: null })
  })

  it('an already-matching licence is a successful no-op', async () => {
    h.rpc.mockResolvedValue({ data: { synced: false, events: 0 }, error: null, status: 200 })
    expect(await syncLicenseFromRecord(input)).toEqual({ ok: true, data: { synced: false } })
  })

  it('doc201_license_changed maps to the existing licence-changed text', async () => {
    h.rpc.mockResolvedValue({ data: null, error: { code: 'P0001', message: 'doc201_license_changed' }, status: 400 })
    expect(await syncLicenseFromRecord(input)).toEqual({ ok: false, error: LICENSE_CHANGED })
    expect(h.audit).not.toHaveBeenCalled()
  })

  it('doc201_record_changed maps to the record-changed text', async () => {
    h.rpc.mockResolvedValue({ data: null, error: { code: 'P0001', message: 'doc201_record_changed' }, status: 400 })
    expect(await syncLicenseFromRecord(input)).toEqual({ ok: false, error: RECORD_CHANGED })
  })

  it.each([
    ['employee missing', { code: 'P0002', message: 'doc201_employee_missing' }],
    ['bad input', { code: '22023', message: 'doc201_prev_license_required' }],
    ['an unknown P0001 raise', { code: 'P0001', message: 'some internal text' }],
    ['a database error', { code: '42501', message: 'permission denied for table employees' }],
  ])('%s: fixed retry text, never the database text', async (_n, error) => {
    h.rpc.mockResolvedValue({ data: null, error, status: 400 })
    const res = await syncLicenseFromRecord(input)
    expect(res).toEqual({ ok: false, error: RETRY })
    expect(JSON.stringify(res)).not.toContain(error.message)
  })

  it('a transport failure says it may already be synced and flags uncertainty', async () => {
    h.rpc.mockResolvedValue({ data: null, error: { code: '', message: 'fetch failed' }, status: 0 })
    expect(await syncLicenseFromRecord(input)).toEqual({ ok: false, error: MAYBE, uncertain: true })
    expect(h.audit).not.toHaveBeenCalled()
  })
})

describe('getEmployeeLicenseState', () => {
  it('a viewer of neither section is refused and nothing is read', async () => {
    h.canView = false
    expect(await getEmployeeLicenseState('emp-1')).toEqual({ ok: false, error: 'You do not have access to employee documents.' })
  })

  it('returns the licence expiry and version on file, or nulls when there is none', async () => {
    h.licenseRead = { data: { license_expiry_date: '2027-03-01', license_generation: 'gen-1' }, error: null }
    expect(await getEmployeeLicenseState('emp-1')).toEqual({ ok: true, data: { licenseExpiry: '2027-03-01', licenseGeneration: 'gen-1' } })
    h.licenseRead = { data: { license_expiry_date: null, license_generation: null }, error: null }
    expect(await getEmployeeLicenseState('emp-1')).toEqual({ ok: true, data: { licenseExpiry: null, licenseGeneration: null } })
  })

  it('an unreadable employee row is a failure, never a NULL licence', async () => {
    h.licenseRead = { data: null, error: null }
    expect((await getEmployeeLicenseState('emp-1')).ok).toBe(false)
    h.licenseRead = { data: null, error: { code: 'XX000' } }
    expect((await getEmployeeLicenseState('emp-1')).ok).toBe(false)
  })
})
