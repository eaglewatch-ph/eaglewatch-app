import { beforeEach, describe, expect, it, vi } from 'vitest'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'

const h = vi.hoisted(() => ({
  load: vi.fn(async (..._a: unknown[]) => ({ ok: true as const, rows: [] as unknown[], total: 0 } as Record<string, unknown>)),
  exportRows: vi.fn(async (..._a: unknown[]) => [] as unknown[]),
  fetchCsv: null as null | (() => Promise<unknown>),
  filename: '',
}))

vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn() }), useSearchParams: () => new URLSearchParams(window.location.search) }))
vi.mock('../renewed-actions', () => ({ loadRenewedPageAction: h.load }))
vi.mock('../renewed-export-actions', () => ({ exportRenewedRows: h.exportRows }))
vi.mock('@/components/dashboard/ListExportMenu', () => ({
  ListExportMenu: (p: { csv: { filename: string; fetchRows: () => Promise<unknown> } }) => {
    h.fetchCsv = p.csv.fetchRows
    h.filename = p.csv.filename
    return null
  },
}))

import RenewedSection from '../RenewedSection'

const row = (id: string) => ({
  id, employeeId: 'e1', guardName: 'Synthetic Guard', guardCode: 'G-1', detachmentName: 'Det A', docKey: 'lesc' as const,
  oldExpiry: '2026-01-01', newExpiry: '2028-01-01', renewedOn: '2026-11-02', source: 'hand' as const, scan: 'none' as const,
})
const CHIPS = ['All docs', 'License (LESC)', 'Training cert', 'NBI, Police, Barangay', 'Clinic docs', 'Neuro', 'Drug test']

beforeEach(() => {
  h.load.mockReset(); h.load.mockResolvedValue({ ok: true, rows: [], total: 0 }); h.exportRows.mockClear()
  window.history.replaceState(null, '', '/dashboard/admin/deployment/expiring-files')
})

describe('RenewedSection document chips', () => {
  it('renders the same seven document chips as the other cards, All docs lit by default', () => {
    render(<RenewedSection rows={[row('a')]} total={1} windowDays={14} page={1} />)
    const group = screen.getByRole('group', { name: 'Filter renewals by document' })
    expect([...group.querySelectorAll('button')].map((b) => b.textContent)).toEqual(CHIPS)
    expect(screen.getByRole('button', { name: 'All docs' }).getAttribute('aria-pressed')).toBe('true')
  })

  it('a chip resets to page 1, calls the action with it as the 8th arg (null copy before it), and writes ?rdoc; All docs clears it', async () => {
    window.history.replaceState(null, '', '/x?rpage=3')
    render(<RenewedSection rows={[row('a')]} total={80} windowDays={14} page={3} />)
    fireEvent.click(screen.getByRole('button', { name: 'License (LESC)' }))
    await waitFor(() => expect(h.load).toHaveBeenCalledWith(14, 1, null, 10, 'renewed:desc', true, null, 'lesc'))
    const qs = new URLSearchParams(window.location.search)
    expect(qs.get('rdoc')).toBe('lesc')
    expect(qs.get('rpage')).toBeNull()
    expect(screen.getByRole('button', { name: 'License (LESC)' }).getAttribute('aria-pressed')).toBe('true')
    fireEvent.click(screen.getByRole('button', { name: 'All docs' }))
    await waitFor(() => expect(h.load).toHaveBeenLastCalledWith(14, 1, null, 10, 'renewed:desc', true))
    expect(new URLSearchParams(window.location.search).get('rdoc')).toBeNull()
  })

  it('keeps the copy chip alongside: both are sent, and the counts are re-read only when the document chip (or window) changes', async () => {
    const counts = { total: 3, hand: 1, import: 1, renewal: 1 }
    h.load.mockResolvedValue({ ok: true, rows: [], total: 0, counts })
    render(<RenewedSection rows={[row('a')]} total={5} counts={counts} windowDays={14} page={1} copy="hard_missing" />)
    fireEvent.click(screen.getByRole('button', { name: 'Neuro' }))
    await waitFor(() => expect(h.load).toHaveBeenCalledWith(14, 1, null, 10, 'renewed:desc', true, 'hard_missing', 'neuro'))
    // Same window and document chip: a source chip skips the counts read.
    fireEvent.click(screen.getByRole('button', { name: 'Import' }))
    await waitFor(() => expect(h.load).toHaveBeenLastCalledWith(14, 1, 'import', 10, 'renewed:desc', false, 'hard_missing', 'neuro'))
  })

  it('a server render with ?rdoc keeps the chip lit, and the export carries it as the 5th arg and a filename suffix', async () => {
    render(<RenewedSection rows={[row('a')]} total={1} windowDays={14} page={1} doc="clearances" />)
    expect(screen.getByRole('button', { name: 'NBI, Police, Barangay' }).getAttribute('aria-pressed')).toBe('true')
    expect(h.filename).toBe('renewed-201-14d-clearances')
    await h.fetchCsv!()
    expect(h.exportRows).toHaveBeenCalledWith(14, null, 'renewed:desc', null, 'clearances')
  })

  it('without a chip the export keeps its short call and the plain filename', async () => {
    render(<RenewedSection rows={[row('a')]} total={1} windowDays={14} page={1} />)
    expect(h.filename).toBe('renewed-201-14d')
    await h.fetchCsv!()
    expect(h.exportRows).toHaveBeenCalledWith(14, null, 'renewed:desc')
  })

  it('an empty chip result names the chip', () => {
    render(<RenewedSection rows={[]} total={0} windowDays={14} page={1} doc="drug" />)
    expect(screen.getByText('No renewals detected for Drug test in the last 14 days.')).toBeTruthy()
  })

  it('shows the counts the action returned for the chip', async () => {
    h.load.mockResolvedValue({ ok: true, rows: [], total: 0, counts: { total: 9, hand: 3, import: 4, renewal: 2 } })
    render(<RenewedSection rows={[row('a')]} total={1} counts={{ total: 20, hand: 10, import: 5, renewal: 5 }} windowDays={14} page={1} />)
    fireEvent.click(screen.getByRole('button', { name: 'Clinic docs' }))
    await waitFor(() => expect(screen.getByTestId('renewed-source-counts').textContent).toBe('9 renewed · 3 by hand · 4 import · 2 renewal'))
  })
})
