import { beforeEach, describe, expect, it, vi } from 'vitest'
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'

const h = vi.hoisted(() => ({
  load: vi.fn(async (..._a: unknown[]) => ({ ok: true as const, rows: [] as unknown[], total: 0, page: 1 })),
  exportRows: vi.fn(async (..._a: unknown[]) => [] as unknown[]),
  fetchCsv: null as null | (() => Promise<unknown>),
}))

vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn() }), useSearchParams: () => new URLSearchParams(window.location.search) }))
vi.mock('../renewed-actions', () => ({ loadRenewedPageAction: h.load }))
vi.mock('../renewed-export-actions', () => ({ exportRenewedRows: h.exportRows }))
vi.mock('@/components/dashboard/ListExportMenu', () => ({
  ListExportMenu: (p: { csv: { fetchRows: () => Promise<unknown> } }) => {
    h.fetchCsv = p.csv.fetchRows
    return null
  },
}))

import RenewedSection from '../RenewedSection'

const row = (id: string) => ({
  id, employeeId: `e-${id}`, guardName: `Guard ${id}`, guardCode: 'G-1', detachmentName: 'Det A', docKey: 'lesc' as const,
  oldExpiry: '2026-01-01', newExpiry: '2028-01-01', renewedOn: '2026-11-02', source: 'hand' as const, scan: 'none' as const,
})
const th = (name: string) => screen.getByRole('columnheader', { name: new RegExp(name, 'i') })
const search = () => new URLSearchParams(window.location.search)

beforeEach(() => {
  h.load.mockReset()
  h.load.mockResolvedValue({ ok: true, rows: [row('a')], total: 80, page: 1 })
  h.exportRows.mockClear()
  window.history.replaceState(null, '', '/dashboard/admin/deployment/expiring-files')
})

describe('RenewedSection sorting', () => {
  it('marks the default (Renewed on, newest first) with aria-sort and leaves other columns unsorted', () => {
    render(<RenewedSection rows={[row('a')]} total={80} windowDays={14} page={1} />)
    expect(th('Renewed on').getAttribute('aria-sort')).toBe('descending')
    for (const n of ['Guard', 'Detachment', 'Document', 'Old expiry', 'New expiry']) expect(th(n).getAttribute('aria-sort')).toBe('none')
  })

  it('clicking a text header sorts ascending from page 1: action gets the sort, aria-sort flips, ?rsort is written', async () => {
    window.history.replaceState(null, '', '/x?rpage=3')
    render(<RenewedSection rows={[row('a')]} total={80} windowDays={14} page={3} />)
    fireEvent.click(within(th('Guard')).getByRole('button'))
    await waitFor(() => expect(h.load).toHaveBeenCalledWith(14, 1, null, 10, 'guard:asc', true))
    expect(th('Guard').getAttribute('aria-sort')).toBe('ascending')
    expect(th('Renewed on').getAttribute('aria-sort')).toBe('none')
    expect(search().get('rsort')).toBe('guard:asc')
    expect(search().get('rpage')).toBeNull()

    fireEvent.click(within(th('Guard')).getByRole('button'))
    await waitFor(() => expect(h.load).toHaveBeenLastCalledWith(14, 1, null, 10, 'guard:desc', true))
    expect(th('Guard').getAttribute('aria-sort')).toBe('descending')
  })

  it('date headers start newest first; going back to the default drops ?rsort', async () => {
    render(<RenewedSection rows={[row('a')]} total={80} windowDays={14} page={1} />)
    fireEvent.click(within(th('New expiry')).getByRole('button'))
    await waitFor(() => expect(h.load).toHaveBeenLastCalledWith(14, 1, null, 10, 'new_expiry:desc', true))
    expect(search().get('rsort')).toBe('new_expiry:desc')
    fireEvent.click(within(th('Renewed on')).getByRole('button'))
    await waitFor(() => expect(h.load).toHaveBeenLastCalledWith(14, 1, null, 10, 'renewed:desc', true))
    expect(search().get('rsort')).toBeNull()
  })

  it('honours an initial sort prop and sends it with the next page request and the CSV export', async () => {
    window.history.replaceState(null, '', '/x?rsort=detachment:asc')
    render(<RenewedSection rows={[row('a')]} total={80} windowDays={14} page={1} sort={{ key: 'detachment', dir: 'asc' }} />)
    expect(th('Detachment').getAttribute('aria-sort')).toBe('ascending')
    fireEvent.click(screen.getByRole('button', { name: /Next/ }))
    await waitFor(() => expect(h.load).toHaveBeenLastCalledWith(14, 2, null, 10, 'detachment:asc', true))
    expect(search().get('rsort')).toBe('detachment:asc')
    await h.fetchCsv?.()
    expect(h.exportRows).toHaveBeenCalledWith(14, null, 'detachment:asc')
  })

  it('shows the source as a chip: Via renewal / By hand (import shows none)', () => {
    render(<RenewedSection rows={[{ ...row('a'), source: 'renewal' as const }, row('b')]} total={2} windowDays={14} page={1} />)
    const table = within(screen.getByRole('table'))
    expect(table.getByText('Via renewal')).toBeTruthy()
    expect(table.getByText('By hand')).toBeTruthy()
  })
})

describe('RenewedSection page size', () => {
  it('offers 10 / 25 / 50 / 100 with 10 selected (the default)', () => {
    render(<RenewedSection rows={[row('a')]} total={80} windowDays={14} page={1} />)
    const select = screen.getByRole('combobox', { name: 'Per page' }) as HTMLSelectElement
    expect(Array.from(select.options).map((o) => o.value)).toEqual(['10', '25', '50', '100'])
    expect(select.value).toBe('10')
  })

  it('changing the size resets to page 1, calls the action with it and writes ?rper (the default 10 drops it)', async () => {
    window.history.replaceState(null, '', '/x?rpage=3')
    render(<RenewedSection rows={[row('a')]} total={80} windowDays={14} page={3} />)
    fireEvent.change(screen.getByRole('combobox', { name: 'Per page' }), { target: { value: '50' } })
    await waitFor(() => expect(h.load).toHaveBeenCalledWith(14, 1, null, 50, 'renewed:desc', true))
    expect(search().get('rper')).toBe('50')
    expect(search().get('rpage')).toBeNull()
    expect((screen.getByRole('combobox', { name: 'Per page' }) as HTMLSelectElement).value).toBe('50')

    fireEvent.change(screen.getByRole('combobox', { name: 'Per page' }), { target: { value: '10' } })
    await waitFor(() => expect(h.load).toHaveBeenLastCalledWith(14, 1, null, 10, 'renewed:desc', true))
    expect(search().get('rper')).toBeNull()
  })

  it('follows the server when it clamps a page past the end', async () => {
    window.history.replaceState(null, '', '/x?rper=100&rpage=4')
    h.load.mockResolvedValue({ ok: true, rows: [row('a')], total: 80, page: 1 })
    render(<RenewedSection rows={[row('a')]} total={80} windowDays={14} page={4} perPage={100} />)
    fireEvent.click(screen.getByRole('button', { name: /Prev/ }))
    await waitFor(() => expect(h.load).toHaveBeenCalledWith(14, 3, null, 100, 'renewed:desc', true))
    await waitFor(() => expect(search().get('rpage')).toBeNull())
    expect(search().get('rper')).toBe('100')
  })
})

describe('RenewedSection failed read', () => {
  // Catches: a failed Renewed read printed as "No renewals detected" (and a Retry that loses the chosen window / source).
  it('a failed first read says it could not load, never "No renewals detected", and Retry re-runs the same view through the action', async () => {
    h.load.mockResolvedValue({ ok: true, rows: [row('a')], total: 1, page: 1 })
    render(<RenewedSection rows={[]} total={0} windowDays={30} page={1} source="hand" loadFailed />)
    expect(screen.getByRole('alert').textContent).toContain("Couldn't load the renewals")
    expect(screen.queryByText(/No renewals detected|No renewals/)).toBeNull()
    let release!: (v: unknown) => void
    h.load.mockReturnValueOnce(new Promise((r) => { release = r }) as never)
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
    await waitFor(() => expect(h.load).toHaveBeenCalledWith(30, 1, 'hand', 10, 'renewed:desc', true))
    // Catches: the table's own "No rows match" shown while the Retry read is still in flight, with nothing to dim yet.
    expect(screen.queryByText(/No rows match|No renewals/)).toBeNull()
    expect(screen.queryByRole('table')).toBeNull()
    release({ ok: true, rows: [row('a')], total: 1, page: 1 })
    await waitFor(() => expect(screen.queryByRole('alert')).toBeNull())
    expect(screen.getAllByText('Guard a').length).toBeGreaterThan(0)
  })

  // Catches: a chip / page change whose read failed showing an empty list; the action's own text stays and Retry re-runs the same read.
  it('an action error keeps its own text and Retry re-runs the same read', async () => {
    h.load.mockResolvedValueOnce({ error: 'Could not load renewals. Please try again.' } as never)
    render(<RenewedSection rows={[row('a')]} total={80} windowDays={14} page={1} />)
    fireEvent.click(screen.getByRole('button', { name: '30d' }))
    expect((await screen.findByRole('alert')).textContent).toContain('Could not load renewals. Please try again.')
    h.load.mockResolvedValue({ ok: true, rows: [row('a')], total: 80, page: 1 })
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
    await waitFor(() => expect(h.load).toHaveBeenLastCalledWith(30, 1, null, 10, 'renewed:desc', true))
    await waitFor(() => expect(screen.queryByRole('alert')).toBeNull())
  })

  // Catches: the phone Sort select wired to a different key than the header button.
  it('the phone Sort select calls the action with the same key the header does', async () => {
    render(<RenewedSection rows={[row('a')]} total={80} windowDays={14} page={1} />)
    fireEvent.change(screen.getByRole('combobox', { name: 'Sort rows' }), { target: { value: 'new_expiry:desc' } })
    await waitFor(() => expect(h.load).toHaveBeenLastCalledWith(14, 1, null, 10, 'new_expiry:desc', true))
    expect(th('New expiry').getAttribute('aria-sort')).toBe('descending')
  })
})
