import React from 'react'
import { describe, it, expect, afterEach, vi } from 'vitest'
import { render, screen, cleanup, fireEvent } from '@testing-library/react'

// All records: the Copies column (badges from the page's projection rows, a dash where there is none) and the filter-bar wiring (?copy= + the
// control only on the records tab).
const h = vi.hoisted(() => ({ tab: 'records', search: '', write: vi.fn(), bar: [] as Array<{ filters: Record<string, unknown>; showCopyFilter?: boolean }> }))
vi.mock('sonner', async () => (await import('@/__tests__/helpers/sonner-mock')).sonnerMock)
vi.mock('@/lib/employees/documents', () => ({ deleteDocumentRecord: vi.fn(), getDocumentSignedUrl: vi.fn(), getEmployeeLicenseState: vi.fn() }))
vi.mock('next/navigation', () => ({
  useRouter: () => ({ refresh: vi.fn(), push: vi.fn(), replace: vi.fn() }),
  useSearchParams: () => new URLSearchParams(h.search || `tab=${h.tab}`),
}))
vi.mock('@/lib/monitoring/sentry-lazy', () => ({ addBreadcrumbLazy: vi.fn() }))
vi.mock('@/lib/use-url-params', () => ({ useUrlParams: () => ({ writeParams: h.write, hrefWith: () => '/x' }) }))
vi.mock('@/components/settings/DisplayPrefsProvider', () => ({ useDisplayPrefs: () => ({ tableDensity: 'comfortable' }) }))
vi.mock('../ExpiringFilesFilterBar', () => ({ default: (p: { filters: Record<string, unknown>; showCopyFilter?: boolean }) => { h.bar.push(p); return null } }))
vi.mock('@/components/dashboard/ListExportMenu', () => ({ ListExportMenu: () => null }))
vi.mock('@/components/admin/queue-page/PaginationFooter', () => ({ default: () => null }))
vi.mock('@/components/SearchableSelect', () => ({ default: () => null }))
vi.mock('../AttachScansButton', () => ({ AttachScansButton: (p: { requested?: boolean; employeeId: string }) => (p.requested ? <div data-testid="attach-dialog">{p.employeeId}</div> : null) }))
vi.mock('@/components/pickers/EmployeePicker', () => ({ default: () => null }))
vi.mock('@/components/employees/DocumentRecordDialog', () => ({ DocumentRecordDialog: ({ trigger }: any) => <>{trigger ?? null}</> }))

import ExpiringFilesClient from '../ExpiringFilesClient'

const row = (id: string) => ({
  id, employeeId: `e-${id}`, employeeName: `Emp ${id}`, guardCode: null, status: null, photoUrl: null,
  detachment: 'Det X', awol_notice_sequence: null, typeLabel: 'NBI', documentTypeId: 't1',
  number: null, issueDate: null, expiryDate: '2026-12-01', filePath: null, fileName: null, remarks: null,
  pendingRenewalId: null, licenseExpiryDate: null,
})
const copyRow = {
  employee_id: 'e-a', doc_key: 'nbi_clearance', lane: 'current', lane_state: 'active', record_id: 'a', soft_state: 'current', hard_receipt_id: 1,
  hard_received_on: '2026-11-12', possession: 'with_hr', deadline: 'none', due_date: null, overdue_days: null, promiser_role: null,
  collected_by_name: null, collected_on: null, hard_stale: false, promise_version_check: null, submission_id: null,
}

function renderTab(copy = '', win = 'expiring', perPage = 25, perPageOptions: number[] = [25], page = 1) {
  return render(
    <ExpiringFilesClient
      today="2026-11-14" rows={[row('a'), row('b')]} total={2} page={page} perPage={perPage} perPageOptions={perPageOptions}
      window={win} documentTypes={[]} sort={null}
      filters={{ type: '', detachment: '', detachmentLabel: '', includeInactive: false, q: '', age: '', guard: '', guardLabel: '', copy }}
      copyByRecord={{ a: copyRow as never }}
      exportProps={{ filename: 'x', columns: [], params: {} }} exportAction={async () => []}
    />,
  )
}

afterEach(() => { cleanup(); h.bar.length = 0; h.tab = 'records'; h.search = ''; h.write.mockClear(); localStorage.clear() })

describe('ExpiringFilesClient copies', () => {
  it('adds a Copies column: badges for a record with a projection row, a dash (not "missing") for one without', () => {
    renderTab()
    expect(screen.getAllByText('Copies').length).toBeGreaterThan(0)
    expect(screen.getAllByTestId('hard-badge-current')[0].textContent).toBe('Hard ✓ Nov 12')
    expect(screen.queryByText(/Hard missing/)).toBeNull()
    expect(screen.getAllByLabelText('No copy information').length).toBeGreaterThan(0)
  })

  it('hands the filter bar the active ?copy= and turns the control on for the records tab only', () => {
    renderTab('promise_overdue')
    const last = h.bar[h.bar.length - 1]
    expect(last.filters.copy).toBe('promise_overdue')
    expect(last.showCopyFilter).toBe(true)
    cleanup(); h.bar.length = 0; h.tab = 'overview'
    renderTab('promise_overdue')
    expect(h.bar[h.bar.length - 1].showCopyFilter).toBe(false)
  })
  it('the Overview drill window (window=current) reads "Not expired" in the Window select', () => {
    renderTab('hard_missing', 'current')
    const sel = screen.getByRole('option', { name: 'Not expired' }) as HTMLOptionElement
    expect(sel.selected).toBe(true)
  })

  // Phone layout (390px): the header action row was a no-wrap flex row, so the Re-certifications chip + Add document + Import pushed
  // the whole page sideways (scrollWidth 413). jsdom has no layout, so the PageHeading stacking classes are the pinned contract.
  it('stacks the header actions on a phone instead of scrolling the page sideways', () => {
    renderTab()
    const cls = document.querySelector('[data-slot="page-actions"]')!.className.split(/\s+/)
    expect(cls).toEqual(expect.arrayContaining(['flex', 'flex-col', 'md:flex-row']))
  })

  it('restoring a larger saved page size keeps the first visible row in view', () => {
    // A link to page 3 of 25 (rows 51-75) with no per_page, saved size 100: page 3 of 100 would be past the end; page 1 holds row 51.
    localStorage.setItem('ef.table.perPage', '100')
    h.search = 'tab=records&page=3'
    renderTab('', 'expiring', 25, [25, 50, 100])
    const sp = new URLSearchParams('tab=records&page=3')
    h.write.mock.calls[0][0](sp)
    expect(sp.get('per_page')).toBe('100')
    expect(sp.get('page')).toBe('1')
  })

  it('restoring a saved size from a stale URL page translates the page actually shown', () => {
    // 50 records at 25: a link to page 9 is served as page 2 (rows 26-50). At saved size 10 the first visible row 26 is on page 3 (rows 21-30), not page 2 or 9.
    localStorage.setItem('ef.table.perPage', '10')
    h.search = 'tab=records&page=9'
    renderTab('', 'expiring', 25, [10, 25], 2)
    const sp = new URLSearchParams('tab=records&page=9')
    h.write.mock.calls[0][0](sp)
    expect(sp.get('per_page')).toBe('10')
    expect(sp.get('page')).toBe('3')
  })
})

describe('ExpiringFilesClient list states', () => {
  const listEl = (over: Record<string, unknown>, filters: Record<string, unknown> = {}) => (
    <ExpiringFilesClient
      today="2026-11-14" rows={[]} total={0} page={1} perPage={25} perPageOptions={[25]}
      window="expiring" documentTypes={[]} sort={null}
      filters={{ type: '', detachment: '', detachmentLabel: '', includeInactive: false, q: '', age: '', guard: '', guardLabel: '', ...filters }}
      exportProps={{ filename: 'x', columns: [], params: {} }} exportAction={async () => []}
      {...over}
    />
  )
  const states = (over: Record<string, unknown>, filters: Record<string, unknown> = {}) => render(listEl(over, filters))

  // Production failure: a document read that errors rendered as "0 results" and "No documents match the current filters", telling the
  // admin the audit was clean when the list had simply not loaded.
  it('a failed document read shows the load-failed alert with Retry, never "0 results" or "No documents match"', () => {
    states({ loadFailed: true })
    expect(screen.getByRole('alert')).toHaveTextContent("Couldn't load the document list")
    expect(screen.getByRole('button', { name: 'Retry' })).toBeInTheDocument()
    expect(screen.queryByText(/0 results/)).toBeNull()
    expect(screen.queryByText(/No documents match/)).toBeNull()
  })

  it('an empty result with no filters says nothing is on file; with a filter it offers Clear filters', () => {
    states({})
    expect(screen.getAllByText('No documents on file in this window.').length).toBeGreaterThan(0)
    expect(screen.queryByRole('button', { name: 'Clear filters' })).toBeNull()
    cleanup()
    states({}, { q: 'zzz' })
    expect(screen.getAllByRole('button', { name: 'Clear filters' }).length).toBeGreaterThan(0)
  })

  // A legacy ?type= bookmark has no ?tab=: Clear filters dropped the only thing that selected All records, so the user landed on Overview.
  it('Clear filters on a legacy bookmark without ?tab= keeps the user on All records', () => {
    h.search = 'type=nbi'
    states({}, { type: 'nbi' })
    fireEvent.click(screen.getAllByRole('button', { name: 'Clear filters' })[0])
    const sp = new URLSearchParams('type=nbi')
    h.write.mock.calls[0][0](sp)
    expect(sp.get('type')).toBeNull()
    expect(sp.get('tab')).toBe('records')
  })

  // A calendar drill-down (?month=, no ?window=) lists that month, not the 90-day window the sentence describes.
  it('says "next 90 days" only when the window applies, not for a month drill-down', () => {
    states({})
    expect(screen.getByText(/expire in the next 90 days/)).toBeInTheDocument()
    cleanup()
    h.search = 'tab=records&month=2027-03'
    states({})
    expect(screen.queryByText(/next 90 days/)).toBeNull()
  })

  // The upload's refresh can drop the row (e.g. under ?copy=soft_missing): the dialog, with its failed-file messages, must not go with it.
  it('keeps the Attach scan dialog open after its row leaves the list', () => {
    const { rerender } = states({ rows: [row('a')], total: 1, canEditDocuments: true })
    fireEvent.click(screen.getAllByRole('button', { name: 'Attach scan' })[0])
    expect(screen.getAllByTestId('attach-dialog')).toHaveLength(1)
    rerender(listEl({ rows: [], total: 0, canEditDocuments: true }))
    expect(screen.getAllByTestId('attach-dialog')).toHaveLength(1)
    expect(screen.getByTestId('attach-dialog').textContent).toBe('e-a')
  })

  // Two documents of one guard share a date and status: the collapsed phone card must say which one it is.
  it('puts the document type on the phone card face, with the expiry', () => {
    renderTab()
    expect(screen.getAllByText(/NBI ·/).length).toBeGreaterThan(0)
  })
})
