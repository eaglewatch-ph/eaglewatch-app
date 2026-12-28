import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest'
import { render, screen, cleanup, fireEvent, within } from '@testing-library/react'
import type { ScanHistoryEntry } from '@/lib/doc201/copy-view'

// The server tab with every read mocked: only what the tab does with a read that could not be trusted is under test.
const listEmployeeDocuments = vi.fn()
vi.mock('@/lib/employees/documents', () => ({ listEmployeeDocuments: (...a: unknown[]) => listEmployeeDocuments(...a), getDocumentSignedUrl: vi.fn() }))
vi.mock('@/lib/employees/document-types', () => ({ listDocumentTypes: async () => [] }))
vi.mock('@/lib/supabase/server', () => ({ createClient: async () => ({}) }))
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: () => ({}) }))
const loadScanUploads = vi.fn()
vi.mock('@/lib/doc201/copy-history', () => ({ loadScanUploads: (...a: unknown[]) => loadScanUploads(...a), loadScanHistory: async () => [], loadCopyLedger: async () => [] }))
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
vi.mock('@/components/employees/DocumentRecordDialog', () => ({ DocumentRecordDialog: () => null }))
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh: vi.fn(), push: vi.fn() }) }))

import DocumentsTab from '../DocumentsTab'

const lite = { id: 'e1', fullName: 'Test Person', guardCode: null, position: null, detachmentId: null, detachmentName: null, employeeType: 'office', licenseExpiryDate: null }

beforeEach(() => {
  listEmployeeDocuments.mockResolvedValue([])
  loadScanUploads.mockResolvedValue(new Map())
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

  // Catches: a failed "who uploaded" read blanking the whole tab.
  it('a rejecting upload read still shows the checklist and the table', async () => {
    loadScanUploads.mockRejectedValue({ code: '57014' })
    render(await DocumentsTab({ employeeId: 'e1' }))
    expect(screen.getByText('201 checklist')).toBeInTheDocument()
    expect(screen.getByText('documents table')).toBeInTheDocument()
  })

  it('a good read shows the table and no alert', async () => {
    render(await DocumentsTab({ employeeId: 'e1' }))
    expect(screen.getByText('documents table')).toBeInTheDocument()
    expect(screen.queryByRole('alert')).toBeNull()
  })
})

describe('201 Files checklist: download selected', () => {
  const type = { id: 't1', key: 'diploma', label: 'Diploma', default_validity_months: null, requires_expiry: false, is_required: false, applies_to: 'all' as const, reminder_days: [60, 30, 7], sort_order: 1, is_active: true }
  const record = { id: 'r1', employee_id: 'e1', document_type_id: 't1', document_number: null, issue_date: null, expiry_date: null, file_path: 'e1/t1/a.pdf', file_name: 'a.pdf', file_size: 1, mime_type: 'application/pdf', remarks: null }
  async function panel(records: (typeof record)[], uploads: Record<string, { byName: string | null; at: string }> | null = {}, scans: ScanHistoryEntry[] = []) {
    const { default: Panel } = await vi.importActual<typeof import('../Checklist201Panel')>('../Checklist201Panel')
    const { buildChecklist201 } = await import('@/lib/employees/checklist-201')
    return <Panel employeeId="e1" checklist={buildChecklist201([type], records, { isSupervisor: false }, '2026-11-05')} scans={scans} uploads={uploads} documentTypes={[type]} canEdit={false} licenseExpiry={{ known: false }} licenseGeneration={{ known: false }} />
  }
  const tick = () => fireEvent.click(screen.getAllByRole('checkbox', { name: /Select Diploma/ })[0])

  // Catches: "All versions" says nothing about who sent the current file, or a failed read of that hides the file itself.
  it('names who uploaded the current file, and says so when that could not be loaded', async () => {
    const open = () => fireEvent.click(screen.getAllByRole('button', { name: 'All versions of Diploma' })[0])
    const current = () => screen.getByText('Current').closest('div')!
    // No current file, one earlier scan: its "who uploaded" is just as unknown.
    render(await panel([], null, [{ id: 1, docKey: 'diploma', docLabel: 'Diploma', forExpiry: null, uploadedAt: null, uploadedByName: null, supersededAt: '2026-10-30T02:00:00Z', supersededByName: null, reason: 'replaced', purgedAt: null, purgePending: false }]))
    open()
    expect(screen.getByText(/Who uploaded these scans could not be loaded/)).toBeInTheDocument()
    cleanup()
    render(await panel([record], { r1: { byName: 'Sam Sender', at: '2026-10-30T02:00:00Z' } }))
    open()
    expect(current()).toHaveTextContent('Current · a.pdf · uploaded October 30, 2026 by Sam Sender')
    cleanup()
    render(await panel([record], null))
    open()
    expect(screen.getByText(/Who uploaded these scans could not be loaded/)).toBeInTheDocument() // getByText: said once, not per line
    expect(within(current()).getByRole('button', { name: 'View' })).toBeInTheDocument()
  })

  // Catches: an expired session follows the redirect to the login page, which is saved as 201-files.pdf.
  it('shows the signed-out text instead of saving a login page', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('<html>', { status: 200, headers: { 'Content-Type': 'text/html' } })))
    const create = vi.fn(() => 'blob:x')
    URL.createObjectURL = create
    render(await panel([record]))
    tick()
    fireEvent.click(screen.getByRole('button', { name: /Download selected/ }))
    expect(await screen.findByRole('alert')).toHaveTextContent('You are signed out')
    expect(create).not.toHaveBeenCalled()
    vi.unstubAllGlobals()
  })

  // Catches: a ticked record that is then deleted stays selected, with no box to untick, and every download is refused.
  it('drops a ticked file whose record is gone', async () => {
    const view = render(await panel([record]))
    tick()
    expect(screen.getByRole('button', { name: /Download selected/ })).toHaveTextContent('(1)')
    view.rerender(await panel([]))
    expect(screen.getByRole('button', { name: /Download selected/ })).toBeDisabled()
    expect(screen.getByRole('button', { name: /Download selected/ })).not.toHaveTextContent('(1)')
  })
})

describe('201 Files checklist: licence date mismatch', () => {
  const type = { id: 't3', key: 'security_license', label: 'Security License', default_validity_months: null, requires_expiry: true, is_required: false, applies_to: 'all' as const, reminder_days: [], sort_order: 1, is_active: true }
  const record = { id: 'r3', employee_id: 'e1', document_type_id: 't3', document_number: null, issue_date: null, expiry_date: '2029-03-01', file_path: null, file_name: null, file_size: null, mime_type: null, remarks: null }
  async function row(licence: string) {
    const { default: Panel } = await vi.importActual<typeof import('../Checklist201Panel')>('../Checklist201Panel')
    const { buildChecklist201 } = await import('@/lib/employees/checklist-201')
    render(<Panel employeeId="e1" checklist={buildChecklist201([type], [record], { isSupervisor: false, licenseExpiry: licence }, '2026-11-05')} scans={[]} uploads={{}} documentTypes={[type]} canEdit licenseExpiry={{ known: true, value: licence }} licenseGeneration={{ known: false }} />)
  }

  // Catches: the wrong licence date is only flagged inside the collapsed "Edit or delete records" list, so HR never sees it.
  it('shows the mismatch and the sync button on the checklist row without opening anything', async () => {
    await row('2026-03-01')
    expect(screen.getAllByText(/Licence on file:/)[0]).toHaveTextContent('Licence on file: March 1, 2026')
    expect(screen.getAllByRole('button', { name: 'Sync licence from this record' }).length).toBeGreaterThan(0)
  })

  // Catches: every Security License row nagging HR to sync a licence that already matches the record.
  it('shows neither when the dates are equal', async () => {
    await row('2029-03-01')
    expect(screen.queryByText(/Licence on file/)).toBeNull()
    expect(screen.queryByRole('button', { name: 'Sync licence from this record' })).toBeNull()
  })
})
