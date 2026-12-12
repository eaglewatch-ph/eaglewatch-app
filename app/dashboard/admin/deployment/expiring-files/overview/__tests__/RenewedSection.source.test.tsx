import { beforeEach, describe, expect, it, vi } from 'vitest'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'

const h = vi.hoisted(() => ({
  load: vi.fn(async (..._a: unknown[]) => ({ ok: true as const, rows: [] as unknown[], total: 0 })),
  exportRows: vi.fn(async (..._a: unknown[]) => [] as unknown[]),
  csvFilename: '' as string,
  fetchCsv: null as null | (() => Promise<unknown>),
}))

vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn() }), useSearchParams: () => new URLSearchParams(window.location.search) }))
vi.mock('../renewed-actions', () => ({ loadRenewedPageAction: h.load }))
vi.mock('../renewed-export-actions', () => ({ exportRenewedRows: h.exportRows }))
vi.mock('@/components/dashboard/ListExportMenu', () => ({
  ListExportMenu: (p: { csv: { filename: string; fetchRows: () => Promise<unknown> } }) => {
    h.csvFilename = p.csv.filename
    h.fetchCsv = p.csv.fetchRows
    return null
  },
}))

import RenewedSection from '../RenewedSection'

const row = (id: string) => ({
  id, employeeId: 'e-1', guardName: 'Synthetic Guard', guardCode: 'G-1', detachmentName: 'Det A', docKey: 'lesc' as const,
  oldExpiry: '2026-01-01', newExpiry: '2028-01-01', renewedOn: '2026-11-02', source: 'hand' as const, scan: 'none' as const,
})

beforeEach(() => {
  h.load.mockReset(); h.load.mockResolvedValue({ ok: true, rows: [], total: 0 }); h.exportRows.mockClear(); h.csvFilename = ''
  window.history.replaceState(null, '', '/dashboard/admin/deployment/expiring-files')
})

describe('RenewedSection source filter', () => {
  it('renders All · By hand · Import · Renewal chips with the initial one pressed', () => {
    render(<RenewedSection rows={[row('a')]} total={1} windowDays={14} page={1} source="hand" />)
    const pressed = (n: string) => screen.getByRole('button', { name: n }).getAttribute('aria-pressed')
    expect(pressed('By hand')).toBe('true')
    expect(pressed('All')).toBe('false')
    expect(screen.getByRole('button', { name: 'Import' })).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Renewal' })).toBeTruthy()
  })

  it('changing the source resets to page 1, calls the action with it and writes ?rsrc', async () => {
    window.history.replaceState(null, '', '/dashboard/admin/deployment/expiring-files?rpage=3')
    render(<RenewedSection rows={[row('a')]} total={80} windowDays={14} page={3} />)
    fireEvent.click(screen.getByRole('button', { name: 'Import' }))
    await waitFor(() => expect(h.load).toHaveBeenCalledWith(14, 1, 'import', 10, 'renewed:desc', true))
    const qs = new URLSearchParams(window.location.search)
    expect(qs.get('rsrc')).toBe('import')
    expect(qs.get('rpage')).toBeNull()

    fireEvent.click(screen.getByRole('button', { name: 'All' }))
    await waitFor(() => expect(h.load).toHaveBeenLastCalledWith(14, 1, null, 10, 'renewed:desc', true))
    expect(new URLSearchParams(window.location.search).get('rsrc')).toBeNull()
  })

  it('a direct ?rsrc=hand&rpage=2 render pages within the filter: Next / Prev keep the source', async () => {
    h.load.mockResolvedValue({ ok: true, rows: [row('a')], total: 80 })
    window.history.replaceState(null, '', '/x?rsrc=hand&rpage=2')
    render(<RenewedSection rows={[row('a')]} total={80} windowDays={14} page={2} source="hand" />)
    fireEvent.click(screen.getByRole('button', { name: /Next/ }))
    await waitFor(() => expect(h.load).toHaveBeenLastCalledWith(14, 3, 'hand', 10, 'renewed:desc', true))
    expect(window.location.search).toContain('rsrc=hand')
    expect(window.location.search).toContain('rpage=3')
    fireEvent.click(screen.getByRole('button', { name: /Prev/ }))
    await waitFor(() => expect(h.load).toHaveBeenLastCalledWith(14, 2, 'hand', 10, 'renewed:desc', true))
  })

  it('names the filter in the empty state and in the CSV filename; export gets the source', async () => {
    render(<RenewedSection rows={[]} total={0} windowDays={14} page={1} source="hand" />)
    expect(screen.getByText('No by-hand renewals in the last 14 days.')).toBeTruthy()
    expect(h.csvFilename).toBe('renewed-201-14d-hand')
    await h.fetchCsv?.()
    expect(h.exportRows).toHaveBeenCalledWith(14, 'hand', 'renewed:desc')
  })

  it('keeps the unfiltered empty text and filename for All', () => {
    render(<RenewedSection rows={[]} total={0} windowDays={14} page={1} />)
    expect(screen.getByText('No renewals detected in the last 14 days.')).toBeTruthy()
    expect(h.csvFilename).toBe('renewed-201-14d')
  })
})
