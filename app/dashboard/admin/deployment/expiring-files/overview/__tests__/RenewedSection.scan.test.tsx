import { beforeEach, describe, expect, it, vi } from 'vitest'
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'

const h = vi.hoisted(() => ({
  load: vi.fn(async (..._a: unknown[]) => ({ ok: true as const, rows: [] as unknown[], total: 0 })),
  scan: vi.fn(async (..._a: unknown[]): Promise<unknown> => ({ ok: true, data: { url: 'https://signed.example/s.pdf', mimeType: 'application/pdf', fileName: 'scan.pdf' } })),
  open: vi.fn(),
}))

vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn() }), useSearchParams: () => new URLSearchParams(window.location.search) }))
vi.mock('../renewed-actions', () => ({ loadRenewedPageAction: h.load }))
vi.mock('../renewed-export-actions', () => ({ exportRenewedRows: vi.fn() }))
vi.mock('../renewal-scan-actions', () => ({ getRenewalScanUrl: h.scan }))
vi.mock('@/components/dashboard/ListExportMenu', () => ({ ListExportMenu: () => null }))

import RenewedSection from '../RenewedSection'
import { stubScanFetch } from '@/components/doc201/__tests__/scan-fetch'

const copyRow = (over: Record<string, unknown> = {}) => ({
  employee_id: 'e1', doc_key: 'nbi_clearance', lane: 'current', lane_state: 'active', record_id: 'r1', soft_state: 'current', hard_receipt_id: null,
  hard_received_on: null, possession: 'with_guard', deadline: 'none', due_date: null, collected_by_name: null, ...over,
})
const row = (id: string, over: Record<string, unknown> = {}) => ({
  id, employeeId: 'e1', guardName: `Guard ${id}`, guardCode: 'G-1', detachmentName: 'Det A', docKey: 'nbi_clearance' as const,
  oldExpiry: '2026-01-01', newExpiry: '2028-01-01', renewedOn: '2026-11-02', source: 'hand' as const, scan: 'available' as const, copy: copyRow(), ...over,
})
const mount = (rows: unknown[], extra: Record<string, unknown> = {}) =>
  render(<RenewedSection rows={rows as never} total={rows.length} windowDays={14} page={1} {...extra} />)

beforeEach(async () => {
  await stubScanFetch('ok') // the shared dialog fetches and verifies a PDF before showing it
  h.scan.mockClear(); h.open.mockClear()
  h.scan.mockResolvedValue({ ok: true, data: { url: 'https://signed.example/s.pdf', mimeType: 'application/pdf', fileName: 'scan.pdf' } })
  vi.stubGlobal('open', h.open)
  window.history.replaceState(null, '', '/dashboard/admin/deployment/expiring-files')
})

describe('Renewed Scan column', () => {
  it('has a Scan header right after Document', () => {
    mount([row('a')])
    const heads = screen.getAllByRole('columnheader').map((c) => c.textContent?.trim())
    expect(heads.indexOf('Scan')).toBe(heads.findIndex((t) => t?.startsWith('Document')) + 1)
  })

  it('View asks the server for THAT renewal (by event id) and opens the PDF in the shared dialog', async () => {
    mount([row('a'), row('b')])
    fireEvent.click(screen.getAllByRole('button', { name: 'View' })[1])
    await waitFor(() => expect(screen.getByTitle('scan.pdf')).toBeTruthy())
    expect(h.scan).toHaveBeenCalledWith('b')
    expect(screen.getByTitle('scan.pdf').getAttribute('src')).toMatch(/^blob:/) // the verified bytes, not a second request
    expect(screen.getByRole('link', { name: 'Open in new tab' }).getAttribute('href')).toBe('https://signed.example/s.pdf')
    expect(screen.getByRole('button', { name: 'Close preview' })).toBeTruthy()
  })

  // Owner decision: the verified PDF load applies to the Renewed table too. An expired signed URL used to open the browser's own error page in the frame.
  it('a PDF whose signed URL has expired shows the failure text instead of a frame', async () => {
    await stubScanFetch('expired')
    mount([row('a')])
    fireEvent.click(screen.getByRole('button', { name: 'View' }))
    await waitFor(() => expect(screen.getByText('This scan could not be loaded.')).toBeTruthy())
    expect(screen.queryByTitle('scan.pdf')).toBeNull()
  })

  it('an image opens in an <img>', async () => {
    h.scan.mockResolvedValue({ ok: true, data: { url: 'https://signed.example/s.png', mimeType: 'image/png', fileName: 's.png' } })
    mount([row('a')])
    fireEvent.click(screen.getByRole('button', { name: 'View' }))
    await waitFor(() => expect(screen.getByAltText('s.png')).toBeTruthy())
  })

  it('Download in the dialog asks for an attachment URL and opens it', async () => {
    mount([row('a')])
    fireEvent.click(screen.getByRole('button', { name: 'View' }))
    await waitFor(() => expect(screen.getByTitle('scan.pdf')).toBeTruthy())
    h.scan.mockClear()
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Download' }))
    await waitFor(() => expect(h.scan).toHaveBeenCalledWith('a', { download: true }))
    await waitFor(() => expect(h.open).toHaveBeenCalledWith('https://signed.example/s.pdf', '_blank', 'noopener,noreferrer'))
  })

  it('a renewal with no scan shows muted "No scan for this renewal" and no View button', () => {
    mount([row('a', { scan: 'none' })])
    expect(within(screen.getByRole('table')).getByText('No scan for this renewal')).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'View' })).toBeNull()
  })

  it('"No scan for this renewal" opens a why: the Security License text names 12 Nov 2026, other documents get the generic text', () => {
    mount([row('lesc', { scan: 'none', docKey: 'lesc' }), row('nbi', { scan: 'none' })])
    const triggers = screen.getAllByRole('button', { name: /why there is no scan/i })
    expect(triggers).toHaveLength(2)
    fireEvent.click(triggers[0])
    expect(screen.getByRole('dialog', { name: /why there is no scan/i }).textContent).toContain('on or before 12 Nov 2026')
    fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Escape' })
    fireEvent.click(triggers[1])
    const generic = screen.getByRole('dialog', { name: /why there is no scan/i }).textContent ?? ''
    expect(generic).toContain('No scan was filed with this renewal, or a newer file without a matching record replaced it.')
    expect(generic).not.toContain('12 Nov 2026')
  })

  it('an Excel-import row names the import as the cause (Security License included); a renewal-approval row keeps the Security License text', () => {
    mount([row('imp-lesc', { scan: 'none', docKey: 'lesc', source: 'import' }), row('imp-nbi', { scan: 'none', source: 'import' }), row('ren-lesc', { scan: 'none', docKey: 'lesc', source: 'renewal' })])
    const triggers = screen.getAllByRole('button', { name: /why there is no scan/i })
    expect(triggers).toHaveLength(3)
    for (const i of [0, 1]) {
      fireEvent.click(triggers[i])
      const text = screen.getByRole('dialog', { name: /why there is no scan/i }).textContent ?? ''
      expect(text).toContain('This renewal came from the Excel import, which updates dates only')
      expect(text).toContain("Upload the scan on the guard's 201 profile.")
      expect(text).not.toContain('12 Nov 2026')
      fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Escape' })
    }
    fireEvent.click(triggers[2])
    const lesc = screen.getByRole('dialog', { name: /why there is no scan/i }).textContent ?? ''
    expect(lesc).toContain('on or before 12 Nov 2026')
    expect(lesc).not.toContain('Excel import')
  })

  it('an available or unavailable scan carries no why', () => {
    mount([row('a'), row('b', { scan: 'unavailable' })])
    expect(screen.queryAllByRole('button', { name: /why there is no scan/i })).toHaveLength(0)
  })

  it('a failed lookup shows "Scan unavailable", never "No scan for this renewal"', () => {
    mount([row('a', { scan: 'unavailable' })])
    expect(within(screen.getByRole('table')).getByText('Scan unavailable')).toBeTruthy()
    expect(screen.queryByText('No scan for this renewal')).toBeNull()
  })

  it('a signed-URL failure shows the action\'s fixed "Scan no longer available" under View and opens no dialog', async () => {
    h.scan.mockResolvedValue({ error: 'Scan no longer available' })
    mount([row('a')])
    fireEvent.click(screen.getByRole('button', { name: 'View' }))
    await waitFor(() => expect(screen.getByTestId('renewed-scan-message').textContent).toBe('Scan no longer available'))
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it('a rejecting action prints the fixed unavailable text, never the exception text', async () => {
    h.scan.mockRejectedValue(new Error('secret stack'))
    mount([row('a')])
    fireEvent.click(screen.getByRole('button', { name: 'View' }))
    await waitFor(() => expect(screen.getByTestId('renewed-scan-message').textContent).toBe('Scan unavailable'))
    expect(document.body.textContent).not.toContain('secret stack')
  })
})

describe('Renewed current-scan note under View', () => {
  it.each([
    ['old', 'Current scan: old'],
    ['unverified', 'Current scan: unverified'],
    ['none', 'No current scan'],
  ])('soft_state %s prints "%s"', (soft_state, text) => {
    mount([row('a', { copy: copyRow({ soft_state }) })])
    expect(screen.getByTestId('renewed-scan-note').textContent).toBe(text)
  })

  it('says nothing for a current scan, and for a row without copy information', () => {
    mount([row('a', { copy: copyRow({ soft_state: 'current' }) }), row('b', { copy: null })])
    expect(screen.queryAllByTestId('renewed-scan-note')).toHaveLength(0)
  })

  it('says nothing when the copy read failed (copyUnavailable)', () => {
    mount([row('a', { copy: copyRow({ soft_state: 'old' }) })], { copyUnavailable: true })
    expect(screen.queryAllByTestId('renewed-scan-note')).toHaveLength(0)
  })
})

describe('Renewed Copy cell: one plain-text state', () => {
  const cell = (over: Record<string, unknown>) => {
    mount([row('a', { copy: copyRow(over) })])
    return screen.getByTestId('renewed-copy-cell').textContent
  }
  it('Received <date>', () => expect(cell({ hard_receipt_id: 3, hard_received_on: '2026-11-04', possession: 'with_hr' })).toBe('Received Nov 4'))
  it('With <supervisor> · due <date>', () => expect(cell({ possession: 'with_supervisor', collected_by_name: 'Ana', deadline: 'due', due_date: '2026-11-20' })).toBe('With Ana · due Nov 20'))
  it('With <supervisor> · past due date', () => expect(cell({ possession: 'with_supervisor', collected_by_name: 'Ana', deadline: 'overdue', due_date: '2026-11-01' })).toBe('With Ana · past due date'))
  it('Past due date (<date>)', () => expect(cell({ deadline: 'overdue', due_date: '2026-11-01' })).toBe('Past due date (Nov 1)'))
  it('Due <date>', () => expect(cell({ deadline: 'due', due_date: '2026-11-20' })).toBe('Due Nov 20'))
  it('No hard copy', () => expect(cell({})).toBe('No hard copy'))
  it('no projection row: a dash with the "No copy information" label (never "No hard copy")', () => {
    mount([row('a', { copy: null })])
    expect(screen.getByTestId('renewed-copy-cell').textContent).toBe('—')
    expect(within(screen.getByRole('table')).getByLabelText('No copy information')).toBeTruthy()
  })
  it('copy read failed: the column is hidden and the note explains it (no "No hard copy" anywhere)', () => {
    mount([row('a', { copy: null })], { copyUnavailable: true })
    expect(screen.queryByTestId('renewed-copy-cell')).toBeNull()
    expect(screen.getByTestId('renewed-copy-unavailable')).toBeTruthy()
    expect(within(screen.getByRole('table')).queryByText('No hard copy')).toBeNull()
  })
  it('prints no badges', () => {
    mount([row('a', { copy: copyRow({ soft_state: 'old' }) })])
    expect(screen.queryByTestId('hard-badge-current')).toBeNull()
    expect(screen.queryByText(/Soft/)).toBeNull()
  })
})

describe('Renewed copy chips', () => {
  it('are labelled No hard copy / No current scan / Past due date (values unchanged)', async () => {
    mount([row('a')])
    const group = screen.getByRole('group', { name: 'Filter renewals by copy status' })
    expect(within(group).getAllByRole('button').map((b) => b.textContent)).toEqual(['All copies', 'No hard copy', 'No current scan', 'Past due date'])
    fireEvent.click(within(group).getByRole('button', { name: 'No current scan' }))
    await waitFor(() => expect(h.load).toHaveBeenLastCalledWith(14, 1, null, 10, 'renewed:desc', true, 'soft_missing'))
    fireEvent.click(within(group).getByRole('button', { name: 'Past due date' }))
    await waitFor(() => expect(h.load).toHaveBeenLastCalledWith(14, 1, null, 10, 'renewed:desc', true, 'promise_overdue'))
    expect(new URLSearchParams(window.location.search).get('rcopy')).toBe('promise_overdue')
  })
})
