import { beforeEach, describe, expect, it, vi } from 'vitest'
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'

const h = vi.hoisted(() => ({
  load: vi.fn(async (..._a: unknown[]): Promise<unknown> => ({ ok: true as const, rows: [], total: 0, counts: null })),
}))

vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn() }), useSearchParams: () => new URLSearchParams(window.location.search) }))
vi.mock('../renewed-actions', () => ({ loadRenewedPageAction: h.load }))
vi.mock('../renewed-export-actions', () => ({ exportRenewedRows: vi.fn(async () => []) }))
vi.mock('@/components/dashboard/ListExportMenu', () => ({ ListExportMenu: () => null }))

import RenewedSection from '../RenewedSection'

const counts = { total: 12, hand: 5, import: 4, renewal: 3 }
const row = (id: string) => ({
  id, employeeId: 'e-1', guardName: 'Synthetic Guard', guardCode: 'G-1', detachmentName: 'Det A', docKey: 'lesc' as const,
  oldExpiry: '2026-01-01', newExpiry: '2028-01-01', renewedOn: '2026-11-02', source: 'hand' as const, scan: 'none' as const,
})
const line = () => screen.queryByTestId('renewed-source-counts')

beforeEach(() => {
  h.load.mockReset()
  h.load.mockResolvedValue({ ok: true, rows: [], total: 0, counts: null })
  window.history.replaceState(null, '', '/dashboard/admin/deployment/expiring-files')
})

describe('RenewedSection per-source counts', () => {
  it('shows the total and the By hand · Import · Renewal breakdown from the one result', () => {
    render(<RenewedSection rows={[]} total={12} counts={counts} windowDays={14} page={1} />)
    expect(line()?.textContent).toBe('12 renewed · 5 by hand · 4 import · 3 renewal')
  })

  it('the parts shown add up to the total shown', () => {
    render(<RenewedSection rows={[]} total={9} counts={counts} windowDays={14} page={1} />)
    const n = (line()?.textContent ?? '').match(/\d+/g)!.map(Number)
    expect(n[0]).toBe(n[1] + n[2] + n[3])
  })

  it('shows zeros rather than hiding when the window is empty', () => {
    render(<RenewedSection rows={[]} total={0} counts={{ total: 0, hand: 0, import: 0, renewal: 0 }} windowDays={14} page={1} />)
    expect(line()?.textContent).toBe('0 renewed · 0 by hand · 0 import · 0 renewal')
  })

  it('falls back to today\'s chips when the counts read failed (null) or the prop is absent', () => {
    const { rerender } = render(<RenewedSection rows={[]} total={0} counts={null} windowDays={14} page={1} />)
    expect(line()).toBeNull()
    expect(screen.getByRole('button', { name: 'By hand' })).toBeTruthy() // the chips themselves are untouched
    rerender(<RenewedSection rows={[]} total={0} windowDays={14} page={1} />)
    expect(line()).toBeNull()
  })

  it('keeps the chip names unchanged (the numbers live in the summary line)', () => {
    render(<RenewedSection rows={[]} total={12} counts={counts} windowDays={14} page={1} />)
    for (const name of ['All', 'By hand', 'Import', 'Renewal']) expect(screen.getByRole('button', { name })).toBeTruthy()
  })

  it('switching the window refreshes the breakdown from the action result', async () => {
    h.load.mockResolvedValue({ ok: true, rows: [], total: 30, counts: { total: 30, hand: 10, import: 15, renewal: 5 } })
    render(<RenewedSection rows={[]} total={12} counts={counts} windowDays={14} page={1} />)
    fireEvent.click(screen.getByRole('button', { name: '30d' }))
    await waitFor(() => expect(line()?.textContent).toBe('30 renewed · 10 by hand · 15 import · 5 renewal'))
  })

  it('a refresh whose counts read failed hides the stale breakdown instead of showing the old window\'s numbers', async () => {
    h.load.mockResolvedValue({ ok: true, rows: [], total: 30, counts: null })
    render(<RenewedSection rows={[]} total={12} counts={counts} windowDays={14} page={1} />)
    fireEvent.click(screen.getByRole('button', { name: '7d' }))
    await waitFor(() => expect(line()).toBeNull())
  })

  it('an action error keeps the last breakdown and the existing error banner', async () => {
    h.load.mockResolvedValue({ error: 'Could not load renewals. Please try again.' })
    render(<RenewedSection rows={[]} total={12} counts={counts} windowDays={14} page={1} />)
    fireEvent.click(screen.getByRole('button', { name: '7d' }))
    await waitFor(() => expect(screen.getByText('Could not load renewals. Please try again.')).toBeTruthy())
  })
})

// Counts depend on the window only: a page turn or chip change inside the same window must not re-read them.
describe('RenewedSection skips the counts read while the window is unchanged', () => {
  const shown = '12 renewed · 5 by hand · 4 import · 3 renewal'

  it('a page turn in the same window asks withCounts=false and keeps the counts line', async () => {
    h.load.mockResolvedValue({ ok: true, rows: [row('b')], total: 80 }) // no `counts` key: "not read, keep yours"
    render(<RenewedSection rows={[row('a')]} total={80} counts={counts} windowDays={14} page={1} />)
    fireEvent.click(screen.getByRole('button', { name: /Next/ }))
    await waitFor(() => expect(h.load).toHaveBeenCalledWith(14, 2, null, 10, 'renewed:desc', false))
    await waitFor(() => expect(screen.getByRole('button', { name: /Prev/ })).toBeTruthy())
    expect(line()?.textContent).toBe(shown)
  })

  it('a source chip change in the same window asks withCounts=false and keeps the counts', async () => {
    h.load.mockResolvedValue({ ok: true, rows: [], total: 4 })
    render(<RenewedSection rows={[]} total={12} counts={counts} windowDays={14} page={1} />)
    fireEvent.click(screen.getByRole('button', { name: 'Import' }))
    await waitFor(() => expect(h.load).toHaveBeenCalledWith(14, 1, 'import', 10, 'renewed:desc', false))
    await waitFor(() => expect(screen.getByText(/No imported renewals|No .* in the last 14 days/)).toBeTruthy())
    expect(line()?.textContent).toBe(shown)
  })

  it('a column sort in the same window asks withCounts=false and keeps the counts', async () => {
    h.load.mockResolvedValue({ ok: true, rows: [row('b')], total: 80, page: 1 })
    render(<RenewedSection rows={[row('a')]} total={80} counts={counts} windowDays={14} page={1} />)
    const guard = screen.getByRole('columnheader', { name: /Guard/i })
    fireEvent.click(within(guard).getByRole('button'))
    await waitFor(() => expect(h.load).toHaveBeenCalledWith(14, 1, null, 10, 'guard:asc', false))
    await waitFor(() => expect(guard.getAttribute('aria-sort')).toBe('ascending'))
    expect(line()?.textContent).toBe(shown)
  })

  it('a page-size change in the same window asks withCounts=false and keeps the counts', async () => {
    h.load.mockResolvedValue({ ok: true, rows: [row('b')], total: 80, page: 1 })
    render(<RenewedSection rows={[row('a')]} total={80} counts={counts} windowDays={14} page={1} />)
    fireEvent.change(screen.getByRole('combobox', { name: 'Per page' }), { target: { value: '50' } })
    await waitFor(() => expect(h.load).toHaveBeenCalledWith(14, 1, null, 50, 'renewed:desc', false))
    await waitFor(() => expect((screen.getByRole('combobox', { name: 'Per page' }) as HTMLSelectElement).value).toBe('50'))
    expect(line()?.textContent).toBe(shown)
  })

  it('a window change asks withCounts=true and renders the new counts', async () => {
    h.load.mockResolvedValue({ ok: true, rows: [], total: 30, counts: { total: 30, hand: 10, import: 15, renewal: 5 } })
    render(<RenewedSection rows={[]} total={12} counts={counts} windowDays={14} page={1} />)
    fireEvent.click(screen.getByRole('button', { name: '30d' }))
    await waitFor(() => expect(h.load).toHaveBeenCalledWith(30, 1, null, 10, 'renewed:desc', true))
    await waitFor(() => expect(line()?.textContent).toBe('30 renewed · 10 by hand · 15 import · 5 renewal'))
  })

  it('after a window change, a chip change in the NEW window skips the read again', async () => {
    h.load.mockResolvedValue({ ok: true, rows: [], total: 30, counts: { total: 30, hand: 10, import: 15, renewal: 5 } })
    render(<RenewedSection rows={[]} total={12} counts={counts} windowDays={14} page={1} />)
    fireEvent.click(screen.getByRole('button', { name: '30d' }))
    await waitFor(() => expect(line()?.textContent).toContain('30 renewed'))
    h.load.mockResolvedValue({ ok: true, rows: [], total: 9 })
    fireEvent.click(screen.getByRole('button', { name: 'Renewal' }))
    await waitFor(() => expect(h.load).toHaveBeenLastCalledWith(30, 1, 'renewal', 10, 'renewed:desc', false))
    expect(line()?.textContent).toContain('30 renewed')
  })

  it('initial counts null (read failed on the server) → the next page turn asks withCounts=true', async () => {
    h.load.mockResolvedValue({ ok: true, rows: [row('b')], total: 80, counts })
    render(<RenewedSection rows={[row('a')]} total={80} counts={null} windowDays={14} page={1} />)
    expect(line()).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: /Next/ }))
    await waitFor(() => expect(h.load).toHaveBeenCalledWith(14, 2, null, 10, 'renewed:desc', true))
    await waitFor(() => expect(line()?.textContent).toBe(shown)) // and the read heals the missing line
  })

  it('a null counts result (read failed) hides the line and the following page turn asks again', async () => {
    h.load.mockResolvedValue({ ok: true, rows: [row('a')], total: 80, counts: null })
    render(<RenewedSection rows={[row('a')]} total={80} counts={counts} windowDays={14} page={1} />)
    fireEvent.click(screen.getByRole('button', { name: '7d' }))
    await waitFor(() => expect(line()).toBeNull())
    fireEvent.click(screen.getByRole('button', { name: /Next/ }))
    await waitFor(() => expect(h.load).toHaveBeenLastCalledWith(7, 2, null, 10, 'renewed:desc', true))
  })

  it('a window change superseded by a source change in the new window still fetches the counts', async () => {
    const pending: ((v: unknown) => void)[] = []
    h.load.mockImplementation(() => new Promise((resolve) => { pending.push(resolve) }))
    render(<RenewedSection rows={[row('a')]} total={80} counts={counts} windowDays={14} page={1} />)
    fireEvent.click(screen.getByRole('button', { name: '30d' }))
    expect(h.load).toHaveBeenLastCalledWith(30, 1, null, 10, 'renewed:desc', true)
    // Page buttons are disabled while busy, but the chips are not: a chip click in the new window supersedes the 30d load.
    fireEvent.click(screen.getByRole('button', { name: 'Import' }))
    expect(h.load).toHaveBeenLastCalledWith(30, 1, 'import', 10, 'renewed:desc', true) // ref still on 14 → counts requested again
    await act(async () => {
      // The superseded response arrives late and is dropped; the applied one carries the counts.
      pending[0]({ ok: true, rows: [row('x')], total: 30, counts: { total: 1, hand: 1, import: 0, renewal: 0 } })
      pending[1]({ ok: true, rows: [row('y')], total: 30, counts: { total: 30, hand: 10, import: 15, renewal: 5 } })
    })
    expect(line()?.textContent).toBe('30 renewed · 10 by hand · 15 import · 5 renewal')
    h.load.mockResolvedValue({ ok: true, rows: [row('z')], total: 30 })
    fireEvent.click(screen.getByRole('button', { name: 'Renewal' }))
    await waitFor(() => expect(h.load).toHaveBeenLastCalledWith(30, 1, 'renewal', 10, 'renewed:desc', false))
  })
})
