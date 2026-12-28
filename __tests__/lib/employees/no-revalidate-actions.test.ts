import { beforeEach, describe, expect, it, vi } from 'vitest'

// These employee-document / document-type actions must NOT
// revalidatePath: every caller router.refresh()es (or hard-reloads) on success,
// and any revalidatePath in an action makes its response carry a second full
// render of the route. Each test drives the SUCCESS path and asserts the ok
// result, so a never-reached success can't pass vacuously.
// demoteSupervisorToGuard left this list when the hard-reloading Demote button
// was replaced by the Change role dialog: it now revalidates the profile once
// at the end (lib/employees/__tests__/reclassify-actions.test.ts covers that).

// a document type id is a canonical uuid (the save action refuses any other spelling)
const T1 = '00000000-0000-4000-8000-0000000000a1'
const mocks = vi.hoisted(() => ({ revalidatePath: vi.fn(), write: vi.fn() }))

vi.mock('next/cache', () => ({ revalidatePath: mocks.revalidatePath }))
vi.mock('@/lib/audit-log', () => ({
  logAuditEvent: vi.fn(async () => undefined),
  AUDIT_ACTIONS: new Proxy({}, { get: () => new Proxy({}, { get: () => 'x' }) }),
}))
vi.mock('@/lib/admin-rbac/document-edit', () => ({
  requireDocumentEdit: vi.fn(async () => ({ ok: true, userId: 'u1' })),
}))
vi.mock('@/lib/admin-rbac/require', () => ({
  requireSectionEdit: vi.fn(async () => ({ ok: true })),
}))
vi.mock('@/lib/admin-rbac/access', () => ({
  getAdminAccess: vi.fn(async () => null),
  canViewSection: vi.fn(() => true),
}))
vi.mock('@/lib/auth', () => ({
  requireAdmin: vi.fn(async () => undefined),
  requireUser: vi.fn(async () => ({ id: 'u1' })),
}))
vi.mock('@/lib/doc201/read', () => ({ getDoc201EventTypeMap: async () => new Map() }))
vi.mock('@/lib/rate-limit/wrap', () => ({
  gate: vi.fn(async () => ({ allowed: true })),
  rateLimitError: () => ({ message: 'limited' }),
}))
vi.mock('@/lib/storage/path-scope', () => ({
  isPathUnderScope: () => true,
  isEmployeeDocumentPath: () => true,
}))

// Chainable, thenable query builder: every method returns the builder;
// awaiting it (or .single()/.maybeSingle()) resolves to a row that satisfies
// every action's pre-checks.
function makeClient() {
  const row = {
    id: 'rec-1', employee_id: 'emp-1', file_path: null, employee_type: 'supervisor',
    guard_code: 'G1', expiry_date: null,
  }
  const q: Record<string, unknown> = {}
  for (const m of ['select', 'insert', 'update', 'delete', 'upsert', 'eq', 'in', 'is', 'order', 'limit']) {
    q[m] = () => q
  }
  q.insert = (row: unknown) => { mocks.write('insert', row); return q }
  q.update = (row: unknown) => { mocks.write('update', row); return q }
  q.single = async () => ({ data: row, error: null })
  q.maybeSingle = async () => ({ data: row, error: null })
  q.then = (resolve: (v: unknown) => unknown) => resolve({ data: [row], error: null })
  return {
    auth: { getUser: async () => ({ data: { user: { id: 'u1' } } }) },
    from: () => q,
    // doc201_manual_record_write: the hand-edit save and delete go through it.
    rpc: async () => ({ data: { row: { id: 'rec-1', file_path: null }, events: 0 }, error: null, status: 200 }),
    storage: { from: () => ({ remove: async () => ({ error: null }) }) },
  }
}
vi.mock('@/lib/supabase/server', () => ({ createClient: async () => makeClient() }))
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: () => makeClient() }))

import { upsertDocumentRecord, attachDocumentFile, deleteDocumentRecord } from '@/lib/employees/documents'
import { upsertDocumentType, setDocumentTypeActive } from '@/lib/employees/document-types'
import { logAuditEvent } from '@/lib/audit-log'

beforeEach(() => {
  mocks.revalidatePath.mockClear()
})

describe('employee actions — no revalidatePath (callers refresh)', () => {
  const cases: Array<[string, () => Promise<unknown>, unknown]> = [
    ['upsertDocumentRecord (insert)', () => upsertDocumentRecord({
      employeeId: 'emp-1', documentTypeId: T1, documentNumber: null, issueDate: null, expiryDate: null, remarks: null,
    }), { ok: true, data: { id: 'rec-1' } }],
    ['upsertDocumentRecord (update)', () => upsertDocumentRecord({
      id: 'rec-1', employeeId: 'emp-1', documentTypeId: T1, documentNumber: null, issueDate: null, expiryDate: null, remarks: null,
    }), { ok: true, data: { id: 'rec-1' } }],
    ['attachDocumentFile', () => attachDocumentFile({
      id: 'rec-1', employeeId: 'emp-1', filePath: 'emp-1/a.pdf', fileName: 'a.pdf', fileSize: 10, mimeType: 'application/pdf',
    }), { ok: true, data: { id: 'rec-1' } }],
    ['deleteDocumentRecord', () => deleteDocumentRecord('rec-1'), { ok: true }],
    ['upsertDocumentType', () => upsertDocumentType({
      key: 'k', label: 'L', default_validity_months: null, requires_expiry: false, is_required: false,
      applies_to: 'all', reminder_days: [30, 14, 7], sort_order: 1,
    }), { ok: true, data: { id: 'rec-1' } }],
    ['setDocumentTypeActive', () => setDocumentTypeActive('t1', false), { ok: true }],
  ]
  it.each(cases)('%s', async (_name, run, expected) => {
    expect(await run()).toEqual(expected)
    expect(mocks.revalidatePath).not.toHaveBeenCalled()
  })
})

// The database refuses a key change (#399) and the form sends the key lower-cased: an edit that re-sends it fails for a stored key with capitals.
describe('upsertDocumentType — the key is written once', () => {
  const input = {
    key: 'k', label: 'L', default_validity_months: null, requires_expiry: false, is_required: false,
    applies_to: 'all' as const, reminder_days: [30, 14, 7], sort_order: 1,
  }
  it('an insert sends the key, an edit does not', async () => {
    mocks.write.mockClear()
    vi.mocked(logAuditEvent).mockClear()
    await upsertDocumentType({ ...input, key: ' k ' })
    await upsertDocumentType({ ...input, id: T1 })
    const [[first, inserted], [second, updated]] = mocks.write.mock.calls
    expect([first, second]).toEqual(['insert', 'update'])
    expect(inserted).toHaveProperty('key', 'k')
    expect(updated).not.toHaveProperty('key')
    // the audit log names only a key the row really got
    const [[insertEvent], [editEvent]] = vi.mocked(logAuditEvent).mock.calls
    expect(editEvent.metadata ?? {}).not.toHaveProperty('key')
    expect(insertEvent.metadata).toHaveProperty('key', 'k')
  })
})
