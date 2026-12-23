import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest'
import { render, screen, cleanup } from '@testing-library/react'

// The server tab with every read mocked: only what the tab does with a read that could not be trusted is under test.
const listEmployeeDocuments = vi.fn()
vi.mock('@/lib/employees/documents', () => ({ listEmployeeDocuments: (...a: unknown[]) => listEmployeeDocuments(...a) }))
vi.mock('@/lib/employees/document-types', () => ({ listDocumentTypes: async () => [] }))
vi.mock('@/lib/supabase/server', () => ({ createClient: async () => ({}) }))
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: () => ({}) }))
vi.mock('@/lib/admin-rbac/document-edit', () => ({ requireDocumentEdit: async () => ({ ok: true }) }))
vi.mock('@/lib/datetime/request-now', () => ({ getRequestTodayPHT: () => '2026-11-05' }))
const getEmployeeLite = vi.fn()
const getDoc201ProfileEvents = vi.fn()
vi.mock('../queries', () => ({
  EMPLOYEE_LITE_READ_ERROR: 'read-error',
  listDocumentAudit: async () => ({ rows: [], more: false }),
  getEmployeeLite: (...a: unknown[]) => getEmployeeLite(...a),
  getDoc201ProfileEvents: (...a: unknown[]) => getDoc201ProfileEvents(...a),
  getLicenseHistory: async () => ({ ok: true, rows: [], since: null }),
  getIsSupervisor: async () => false,
}))
const getDoc201Records = vi.fn()
vi.mock('@/lib/doc201/read', () => ({
  getDoc201TypeMap: async () => new Map(),
  getDoc201EventTypeMap: async () => new Map(),
  getDoc201Records: (...a: unknown[]) => getDoc201Records(...a),
  getDoc201LastImport: async () => null,
  getDoc201PendingSubmissions: async () => [],
  doc201WindowStartIso: () => '2026-10-06T00:00:00Z',
}))
vi.mock('../DocumentsTabClient', () => ({ default: () => <div>documents table</div> }))
vi.mock('../Checklist201Panel', () => ({ default: () => <div>201 checklist</div> }))
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh: vi.fn(), push: vi.fn() }) }))

import DocumentsTab from '../DocumentsTab'

const lite = { id: 'e1', fullName: 'Test Person', guardCode: null, position: null, detachmentId: null, detachmentName: null, employeeType: 'office', licenseExpiryDate: null }

beforeEach(() => {
  listEmployeeDocuments.mockResolvedValue([])
  getEmployeeLite.mockResolvedValue(lite)
  getDoc201Records.mockResolvedValue([])
  getDoc201ProfileEvents.mockResolvedValue([])
  vi.spyOn(console, 'error').mockImplementation(() => {})
})
afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.clearAllMocks() })

describe('DocumentsTab reads that could not be trusted', () => {
  // Catches: listEmployeeDocuments throws on a read error, and nothing below the tab catches it, so the whole
  // employee profile was replaced by the admin error page.
  it('a rejecting document list shows "Couldn\'t load the documents" in the tab, with no table', async () => {
    listEmployeeDocuments.mockRejectedValue({ code: '57014' })
    render(await DocumentsTab({ employeeId: 'e1' }))
    expect(screen.getByText(/Couldn.t load the documents/)).toBeInTheDocument()
    expect(screen.queryByText('documents table')).toBeNull()
    expect(screen.queryByText('201 checklist')).toBeNull() // no records read, no checklist that would paint every type "Not on file"
  })

  // Catches: an employee read error treated as "not a guard", so the 201 panels vanish with no word that anything went wrong.
  it('a failed employee read shows "Couldn\'t load the 201 file details" instead of hiding the 201 panels silently', async () => {
    getEmployeeLite.mockResolvedValue('read-error')
    render(await DocumentsTab({ employeeId: 'e1' }))
    expect(screen.getByText(/Couldn.t load the 201 file details/)).toBeInTheDocument()
    expect(screen.getByText('documents table')).toBeInTheDocument()
    expect(screen.getByText('201 checklist')).toBeInTheDocument()
  })

  // Catches: the 201 record read swallowing a failure into [], so a guard whose record read could not load
  // shows "No 201 document records for this guard yet." (or every document "Missing") instead of an alert.
  it('a guard whose 201 record read rejects (strict) shows "Couldn\'t load the 201 files", not the empty 201 grid', async () => {
    getEmployeeLite.mockResolvedValue({ ...lite, employeeType: 'guard' })
    getDoc201Records.mockRejectedValue({ code: '57014' })
    render(await DocumentsTab({ employeeId: 'e1' }))
    expect(getDoc201Records.mock.calls[0][3]).toMatchObject({ strict: true })
    expect(screen.getByText(/Couldn.t load the 201 files/)).toBeInTheDocument()
    expect(screen.queryByText(/No 201 document records for this guard yet/)).toBeNull()
  })

  // Catches: a failed 201 records read dropping the whole 201 panel, so the history that loaded fine through
  // its own read disappears with it (#169).
  it('a guard whose 201 record read rejects still shows the 201 history that loaded', async () => {
    getEmployeeLite.mockResolvedValue({ ...lite, employeeType: 'guard' })
    getDoc201Records.mockRejectedValue({ code: '57014' })
    getDoc201ProfileEvents.mockResolvedValue([
      { id: 'ev1', kind: 'new_record', docKey: 'nbi_clearance', oldExpiry: null, newExpiry: '2027-01-01', occurredOn: '2026-10-30', source: 'import' },
    ])
    render(await DocumentsTab({ employeeId: 'e1' }))
    expect(screen.getByText(/Couldn.t load the 201 files/)).toBeInTheDocument()
    expect(screen.getByText('201 history (1)')).toBeInTheDocument()
  })

  it('a good read shows the table and no alert', async () => {
    render(await DocumentsTab({ employeeId: 'e1' }))
    expect(screen.getByText('documents table')).toBeInTheDocument()
    expect(screen.queryByRole('alert')).toBeNull()
  })
})
