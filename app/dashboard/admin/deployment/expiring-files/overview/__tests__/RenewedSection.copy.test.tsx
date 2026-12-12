import { beforeEach, describe, expect, it, vi } from 'vitest'
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'

const h = vi.hoisted(() => ({
  load: vi.fn(async (..._a: unknown[]) => ({ ok: true as const, rows: [] as unknown[], total: 0, copyUnavailable: undefined as boolean | undefined })),
  exportRows: vi.fn(async (..._a: unknown[]) => [] as unknown[]),
  fetchCsv: null as null | (() => Promise<unknown>),
  columns: [] as { label: string }[],
}))

vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn() }), useSearchParams: () => new URLSearchParams(window.location.search) }))
vi.mock('../renewed-actions', () => ({ loadRenewedPageAction: h.load }))
vi.mock('../renewed-export-actions', () => ({ exportRenewedRows: h.exportRows }))
vi.mock('@/components/dashboard/ListExportMenu', () => ({
  ListExportMenu: (p: { csv: { fetchRows: () => Promise<unknown>; columns: { label: string }[] } }) => {
    h.fetchCsv = p.csv.fetchRows
    h.columns = p.csv.columns
    return null
  },
}))

import RenewedSection from '../RenewedSection'

const copyRow = (over: Record<string, unknown> = {}) => ({
  employee_id: 'e1', doc_key: 'lesc', lane: 'current', lane_state: 'active', record_id: 'r1', soft_state: 'old', hard_receipt_id: 1,
  hard_received_on: '2026-11-12', possession: 'with_hr', deadline: 'none', due_date: null, overdue_days: null, promiser_role: null,
  collected_by_name: null, collected_on: null, hard_stale: false, promise_version_check: null, submission_id: null, ...over,
})
const row = (id: string, copy?: unknown) => ({
  id, employeeId: 'e1', guardName: 'Synthetic Guard', guardCode: 'G-1', detachmentName: 'Det A', docKey: 'lesc' as const,
  oldExpiry: '2026-01-01', newExpiry: '2028-01-01', renewedOn: '2026-11-02', source: 'hand' as const, scan: 'none' as const, copy: copy as never,
})

beforeEach(() => {
  h.load.mockReset(); h.load.mockResolvedValue({ ok: true, rows: [], total: 0, copyUnavailable: undefined }); h.exportRows.mockClear()
  window.history.replaceState(null, '', '/dashboard/admin/deployment/expiring-files')
})

describe('RenewedSection copy column and chips', () => {
  it('renders the Copy column as ONE plain-text state (no badges), the current-scan note under View, and a dash (never "No hard copy") for a row with no projection', () => {
    render(<RenewedSection rows={[row('a', copyRow()), row('b', null)]} total={2} windowDays={14} page={1} />)
    expect(screen.getByRole('columnheader', { name: /Copy/ })).toBeTruthy()
    expect(screen.getAllByTestId('renewed-copy-cell')[0].textContent).toBe('Received Nov 12')
    expect(within(screen.getByRole('table')).getByText('Current scan: old')).toBeTruthy() // the phone card's Details repeats it
    expect(screen.queryByTestId('hard-badge-current')).toBeNull()
    expect(screen.queryByText('Soft: old scan')).toBeNull()
    expect(screen.getAllByTestId('renewed-copy-cell')[1].textContent).toBe('—')
  })

  it('a copy chip resets to page 1, calls the action with it as the 7th arg and writes ?rcopy; All copies clears it and sends 6 args', async () => {
    window.history.replaceState(null, '', '/x?rpage=3')
    render(<RenewedSection rows={[row('a', copyRow())]} total={80} windowDays={14} page={3} />)
    fireEvent.click(screen.getByRole('button', { name: 'No hard copy' }))
    await waitFor(() => expect(h.load).toHaveBeenCalledWith(14, 1, null, 10, 'renewed:desc', true, 'hard_missing'))
    const qs = new URLSearchParams(window.location.search)
    expect(qs.get('rcopy')).toBe('hard_missing')
    expect(qs.get('rpage')).toBeNull()
    expect(screen.getByRole('button', { name: 'No hard copy' }).getAttribute('aria-pressed')).toBe('true')
    fireEvent.click(screen.getByRole('button', { name: 'All copies' }))
    await waitFor(() => expect(h.load).toHaveBeenLastCalledWith(14, 1, null, 10, 'renewed:desc', true))
    expect(new URLSearchParams(window.location.search).get('rcopy')).toBeNull()
  })

  it('an empty No hard copy result reads as a sentence', () => {
    render(<RenewedSection rows={[]} total={0} windowDays={14} page={1} copy="hard_missing" />)
    expect(screen.getByText('No renewals detected with no hard copy in the last 14 days.')).toBeTruthy()
  })

  it('sorts by the Copy header (worst first) through the action', async () => {
    render(<RenewedSection rows={[row('a', copyRow())]} total={80} windowDays={14} page={1} />)
    fireEvent.click(screen.getByRole('button', { name: 'Copy' }))
    await waitFor(() => expect(h.load).toHaveBeenCalledWith(14, 1, null, 10, 'copy:asc', true))
  })

  it('a server render with ?rcopy keeps the chip pressed and the export carries the chip as its 4th arg and the new CSV columns', async () => {
    render(<RenewedSection rows={[row('a', copyRow())]} total={1} windowDays={14} page={1} copy="promise_overdue" />)
    expect(screen.getByRole('button', { name: 'Past due date' }).getAttribute('aria-pressed')).toBe('true')
    expect(h.columns.map((c) => c.label).some((l) => /promise/i.test(l))).toBe(false)
    expect(h.columns.map((c) => c.label)).toEqual(expect.arrayContaining(['Hard copy', 'Soft copy', 'Due date']))
    h.exportRows.mockResolvedValue([])
    await h.fetchCsv!()
    expect(h.exportRows).toHaveBeenCalledWith(14, null, 'renewed:desc', 'promise_overdue')
  })

  it('when the copy read failed the column is hidden and a note says so', () => {
    render(<RenewedSection rows={[row('a')]} total={1} windowDays={14} page={1} copyUnavailable />)
    expect(screen.queryByRole('columnheader', { name: /Copy/ })).toBeNull()
    expect(screen.getByTestId('renewed-copy-unavailable')).toBeTruthy()
    expect(screen.queryAllByTestId('renewed-copy-cell')).toHaveLength(0)
  })

  // Phone layout (390px): the toolbar (7d/14d/30d, source chips, copy chips, export) was a no-wrap row 701px wide in a 390px page.
  it('wraps the toolbar and each chip group so nothing pushes the page sideways on a phone', () => {
    render(<RenewedSection rows={[row('a', copyRow())]} total={1} windowDays={14} page={1} />)
    const need = ['flex', 'flex-wrap', 'max-w-full']
    expect(screen.getByTestId('renewed-toolbar').className.split(/\s+/)).toEqual(expect.arrayContaining([...need, 'min-w-0']))
    for (const name of ['Filter renewals by source', 'Filter renewals by copy status']) {
      expect(screen.getByRole('group', { name }).className.split(/\s+/)).toEqual(expect.arrayContaining(need))
    }
  })
})
