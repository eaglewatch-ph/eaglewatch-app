import React from 'react'
import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest'
import { render, screen, fireEvent, cleanup, waitFor, act } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { deferred } from '@/__tests__/helpers/confirm-dialog'

// The licence "on file" the record dialogs receive. Row dialogs get the view's licence column ({known:true,value}) and read the
// licence VERSION (getEmployeeLicenseState) when Edit is clicked, opening only once it resolves (the dialog freezes its baseline on
// open); the Add-record picker resolves expiry and version BEFORE mounting the dialog, discards a response for a previously picked
// employee, and both fall back to {known:false} when the lookup fails.
const GEN = '11111111-1111-4111-8111-111111111111'
const GEN2 = '22222222-2222-4222-8222-222222222222'
vi.mock('sonner', async () => (await import('@/__tests__/helpers/sonner-mock')).sonnerMock)
const getEmployeeLicenseState = vi.fn()
vi.mock('@/lib/employees/documents', () => ({
  deleteDocumentRecord: vi.fn(),
  getDocumentSignedUrl: vi.fn(),
  getEmployeeLicenseState: (...a: unknown[]) => getEmployeeLicenseState(...a),
}))
vi.mock('next/navigation', () => ({
  useRouter: () => ({ refresh: vi.fn(), push: vi.fn(), replace: vi.fn() }),
  useSearchParams: () => new URLSearchParams('tab=records'),
}))
vi.mock('@/lib/monitoring/sentry-lazy', () => ({ addBreadcrumbLazy: vi.fn() }))
vi.mock('@/lib/use-url-params', () => ({ useUrlParams: () => ({ writeParams: vi.fn(), hrefWith: () => '/x' }) }))
vi.mock('@/components/settings/DisplayPrefsProvider', () => ({ useDisplayPrefs: () => ({ tableDensity: 'comfortable' }) }))
vi.mock('../ExpiringFilesFilterBar', () => ({ default: () => null }))
vi.mock('@/components/dashboard/ListExportMenu', () => ({ ListExportMenu: () => null }))
vi.mock('@/components/admin/queue-page/PaginationFooter', () => ({ default: () => null }))
vi.mock('@/components/SearchableSelect', () => ({ default: () => null }))
vi.mock('../AttachScansButton', () => ({ AttachScansButton: () => null }))
vi.mock('@/components/pickers/EmployeePicker', () => ({
  default: ({ onChange }: { onChange: (e: { id: string } | null) => void }) => (
    <div>
      <button type="button" onClick={() => onChange({ id: 'emp-1' })}>pick one</button>
      <button type="button" onClick={() => onChange({ id: 'emp-2' })}>pick two</button>
    </div>
  ),
}))
// Records every mount's licence prop; the Add dialog (`open`) renders a probe, row dialogs render their trigger plus a probe.
vi.mock('@/components/employees/DocumentRecordDialog', () => ({
  DocumentRecordDialog: ({ employeeId, record, licenseExpiry, licenseGeneration, open, trigger }: any) => (
    <>
      {trigger ?? null}
      <span
        data-testid={open ? (record ? `edit-open-${record.id}` : 'add-dialog') : `row-dialog-${record?.id}`}
        data-employee={employeeId} data-license={JSON.stringify(licenseExpiry ?? null)} data-generation={JSON.stringify(licenseGeneration ?? null)}
      />
    </>
  ),
}))

import ExpiringFilesClient from '../ExpiringFilesClient'

const row = (id: string, licenseExpiryDate: string | null) => ({
  id, employeeId: `e-${id}`, employeeName: `Emp ${id}`, guardCode: null, status: null, photoUrl: null,
  detachment: 'Det X', awol_notice_sequence: null, typeLabel: 'Security License', documentTypeId: 't1',
  number: null, issueDate: null, expiryDate: '2026-12-01', filePath: null, fileName: null, remarks: null,
  pendingRenewalId: null, licenseExpiryDate,
})

function renderTab(rows = [row('a', '2027-03-01')]) {
  return render(
    <ExpiringFilesClient
      today="2026-11-05" rows={rows} total={rows.length} page={1} perPage={25} perPageOptions={[25]}
      window="expiring" documentTypes={[]} sort={null}
      filters={{ type: '', detachment: '', detachmentLabel: '', includeInactive: false, q: '', age: '', guard: '', guardLabel: '' }}
      exportProps={{ filename: 'x', columns: [], params: {} }} exportAction={async () => []}
      canEditDocuments
    />,
  )
}
const openPicker = () => fireEvent.click(screen.getByRole('button', { name: '+ Add document' }))
const licenseOf = (el: HTMLElement) => JSON.parse(el.getAttribute('data-license')!)
const generationOf = (el: HTMLElement) => JSON.parse(el.getAttribute('data-generation')!)

beforeEach(() => { getEmployeeLicenseState.mockReset() })
afterEach(cleanup)

describe('row dialogs', () => {
  it('receive the licence column of their row as a known value', () => {
    renderTab([row('a', '2027-03-01'), row('b', null)])
    const a = screen.getAllByTestId('row-dialog-a')
    const b = screen.getAllByTestId('row-dialog-b')
    expect(a.length).toBeGreaterThan(0)
    for (const el of a) expect(licenseOf(el)).toEqual({ known: true, value: '2027-03-01' })
    for (const el of b) expect(licenseOf(el)).toEqual({ known: true, value: null })
  })
})

describe('Add record picker', () => {
  it('shows a busy line, mounts nothing until the lookup resolves, then opens the dialog with the licence as known', async () => {
    const d = deferred<unknown>()
    getEmployeeLicenseState.mockReturnValue(d.promise)
    renderTab()
    openPicker()
    fireEvent.click(screen.getByText('pick one'))
    expect(await screen.findByRole('status')).toHaveTextContent('Checking the licence on file')
    expect(screen.queryByTestId('add-dialog')).toBeNull()
    expect(getEmployeeLicenseState).toHaveBeenCalledWith('emp-1')
    await act(async () => { d.resolve({ ok: true, data: { licenseExpiry: '2027-03-01', licenseGeneration: GEN } }) })
    const dlg = await screen.findByTestId('add-dialog')
    expect(dlg.getAttribute('data-employee')).toBe('emp-1')
    expect(licenseOf(dlg)).toEqual({ known: true, value: '2027-03-01' })
    expect(generationOf(dlg)).toEqual({ known: true, value: GEN })
  })

  it('a NULL licence on file opens as known with no value', async () => {
    getEmployeeLicenseState.mockResolvedValue({ ok: true, data: { licenseExpiry: null, licenseGeneration: null } })
    renderTab()
    openPicker()
    fireEvent.click(screen.getByText('pick one'))
    const dlg = await screen.findByTestId('add-dialog')
    expect(licenseOf(dlg)).toEqual({ known: true, value: null })
    expect(generationOf(dlg)).toEqual({ known: true, value: null })
  })

  it.each([
    ['a returned failure', () => getEmployeeLicenseState.mockResolvedValue({ ok: false, error: 'nope' })],
    ['a rejected call', () => getEmployeeLicenseState.mockRejectedValue(new Error('Failed to fetch'))],
  ])('%s opens the dialog with an unknown licence', async (_n, arrange) => {
    arrange()
    renderTab()
    openPicker()
    fireEvent.click(screen.getByText('pick one'))
    const dlg = await screen.findByTestId('add-dialog')
    expect(dlg.getAttribute('data-employee')).toBe('emp-1')
    expect(licenseOf(dlg)).toEqual({ known: false })
    expect(generationOf(dlg)).toEqual({ known: false })
  })

  it('switching employee mid-lookup discards the earlier response: the dialog is for the second employee with ITS licence', async () => {
    const first = deferred<unknown>()
    const second = deferred<unknown>()
    getEmployeeLicenseState.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise)
    renderTab()
    openPicker()
    fireEvent.click(screen.getByText('pick one'))
    fireEvent.click(screen.getByText('pick two'))
    expect(getEmployeeLicenseState).toHaveBeenNthCalledWith(1, 'emp-1')
    expect(getEmployeeLicenseState).toHaveBeenNthCalledWith(2, 'emp-2')
    // the stale answer for employee one lands first and must not open anything
    await act(async () => { first.resolve({ ok: true, data: { licenseExpiry: '2025-01-01', licenseGeneration: GEN } }) })
    expect(screen.queryByTestId('add-dialog')).toBeNull()
    expect(screen.getByRole('status')).toBeInTheDocument()
    await act(async () => { second.resolve({ ok: true, data: { licenseExpiry: '2028-08-08', licenseGeneration: GEN2 } }) })
    const dlg = await screen.findByTestId('add-dialog')
    expect(dlg.getAttribute('data-employee')).toBe('emp-2')
    expect(licenseOf(dlg)).toEqual({ known: true, value: '2028-08-08' })
    expect(generationOf(dlg)).toEqual({ known: true, value: GEN2 })
  })

  it('a stale response arriving AFTER the newer one does not replace it', async () => {
    const first = deferred<unknown>()
    const second = deferred<unknown>()
    getEmployeeLicenseState.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise)
    renderTab()
    openPicker()
    fireEvent.click(screen.getByText('pick one'))
    fireEvent.click(screen.getByText('pick two'))
    await act(async () => { second.resolve({ ok: true, data: { licenseExpiry: '2028-08-08', licenseGeneration: GEN2 } }) })
    await screen.findByTestId('add-dialog')
    await act(async () => { first.resolve({ ok: true, data: { licenseExpiry: '2025-01-01', licenseGeneration: GEN } }) })
    await waitFor(() => {
      const dlg = screen.getByTestId('add-dialog')
      expect(dlg.getAttribute('data-employee')).toBe('emp-2')
      expect(licenseOf(dlg)).toEqual({ known: true, value: '2028-08-08' })
    })
  })
})

describe('row Edit button (licence version read at open)', () => {
  // Edit is in the row's "Action ···" menu (the first menu is the phone card's).
  const chooseEdit = async () => {
    const user = userEvent.setup()
    await user.click(screen.getAllByRole('button', { name: /^Action ··· for Emp a,/ })[0])
    await user.click(await screen.findByRole('menuitem', { name: 'Edit' }))
  }

  it('reads the licence version for the row employee on click, opens the dialog only once it resolves, with the FRESH expiry and version as a pair', async () => {
    const d = deferred<unknown>()
    getEmployeeLicenseState.mockReturnValue(d.promise)
    renderTab([row('a', '2027-03-01')])
    expect(screen.queryByTestId('edit-open-a')).toBeNull()
    await chooseEdit()
    expect(getEmployeeLicenseState).toHaveBeenCalledWith('e-a')
    expect(screen.queryByTestId('edit-open-a')).toBeNull() // not open until the read resolves
    await act(async () => { d.resolve({ ok: true, data: { licenseExpiry: '2099-01-01', licenseGeneration: GEN } }) })
    const dlg = await screen.findByTestId('edit-open-a')
    expect(generationOf(dlg)).toEqual({ known: true, value: GEN })
    expect(licenseOf(dlg)).toEqual({ known: true, value: '2099-01-01' }) // the fresh read, not the page-load column ('2027-03-01')
  })

  it('no licence on file reads as a known null version', async () => {
    getEmployeeLicenseState.mockResolvedValue({ ok: true, data: { licenseExpiry: null, licenseGeneration: null } })
    renderTab([row('a', '2027-03-01')])
    await chooseEdit()
    const dlg = await screen.findByTestId('edit-open-a')
    expect(generationOf(dlg)).toEqual({ known: true, value: null })
    expect(licenseOf(dlg)).toEqual({ known: true, value: null }) // cleared since page load: the stale column ('2027-03-01') is not used
  })

  it.each([
    ['a returned failure', () => getEmployeeLicenseState.mockResolvedValue({ ok: false, error: 'nope' })],
    ['a rejected call', () => getEmployeeLicenseState.mockRejectedValue(new Error('Failed to fetch'))],
  ])('%s opens the dialog with an unknown expiry AND version (the save behaves as for an unknown licence)', async (_n, arrange) => {
    arrange()
    renderTab([row('a', '2027-03-01')])
    await chooseEdit()
    const dlg = await screen.findByTestId('edit-open-a')
    expect(generationOf(dlg)).toEqual({ known: false })
    expect(licenseOf(dlg)).toEqual({ known: false })
  })

  it('the closed row dialogs carry an unknown version until Edit is chosen', () => {
    renderTab([row('a', '2027-03-01')])
    for (const el of screen.getAllByTestId('row-dialog-a')) expect(generationOf(el)).toEqual({ known: false })
  })
})
