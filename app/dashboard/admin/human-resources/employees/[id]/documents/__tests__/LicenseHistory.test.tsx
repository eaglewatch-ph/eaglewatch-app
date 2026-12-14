import { describe, it, expect, afterEach, vi } from 'vitest'
import { render, screen, fireEvent, cleanup, within } from '@testing-library/react'
import LicenseHistory from '../LicenseHistory'
import type { LicenseHistory as Data, LicenseHistoryRow } from '../queries'

vi.mock('@/components/cards/responsive-table', async () => (await import('@/__tests__/helpers/responsive-table-desktop')).desktopOnly())

const row = (over: Partial<LicenseHistoryRow> = {}): LicenseHistoryRow => ({
  id: '1', oldExpiry: '2026-03-01', newExpiry: '2028-03-01', writer: 'apply_renewal', ledgerConflicted: false,
  changedAt: '2026-11-12T03:00:00Z', recordedAt: '2026-11-12T03:00:01Z', ...over,
})
const ok = (rows: LicenseHistoryRow[], since: string | null = '2026-10-01T00:00:00Z'): Data => ({ ok: true, rows, since })
const open = () => fireEvent.click(screen.getByRole('button', { name: /licence history/i }))

afterEach(cleanup)

describe('LicenseHistory', () => {
  it('is collapsed by default and the title carries the count', () => {
    render(<LicenseHistory history={ok([row(), row({ id: '2' })])} />)
    const btn = screen.getByRole('button', { name: /Licence history \(2\)/ })
    expect(btn.getAttribute('aria-expanded')).toBe('false')
    expect(screen.queryByRole('table')).toBeNull()
    fireEvent.click(btn)
    expect(btn.getAttribute('aria-expanded')).toBe('true')
    expect(screen.getByRole('table')).toBeTruthy()
  })

  it('shows When / Change / How, dates in Manila time (16:30Z = 12:30 AM next day), rows in the given order', () => {
    render(<LicenseHistory history={ok([
      row({ id: '3', oldExpiry: '2028-03-01', newExpiry: null, writer: 'other', changedAt: '2026-11-12T16:30:00Z' }),
      row({ id: '2', oldExpiry: null, newExpiry: '2026-03-01', writer: 'import' }),
      row({ id: '1' }),
    ])} />)
    open()
    expect(screen.getAllByRole('columnheader').map((c) => c.textContent)).toEqual(['When', 'Change', 'How'])
    const [, cleared, set, changed] = screen.getAllByRole('row')
    expect(within(cleared).getAllByRole('cell').map((c) => c.textContent)).toEqual(['Nov 13, 2026, 12:30 AM', 'cleared', 'Changed without the 201 screens'])
    expect(within(set).getAllByRole('cell')[1].textContent).toBe('set to March 1, 2026')
    expect(within(set).getAllByRole('cell')[2].textContent).toBe('Excel import')
    expect(within(changed).getAllByRole('cell')[1].textContent).toBe('March 1, 2026 → March 1, 2028')
    expect(within(changed).getAllByRole('cell')[2].textContent).toBe('Renewal approved')
  })

  it('flags a conflicting ledger record with a chip, and only that row', () => {
    render(<LicenseHistory history={ok([row({ id: '2', writer: 'ledger_backfill', oldExpiry: null, ledgerConflicted: true }), row()])} />)
    open()
    expect(screen.getAllByText('Conflicting record')).toHaveLength(1)
    expect(within(screen.getAllByRole('row')[1]).getByText('Conflicting record')).toBeTruthy()
    expect(within(screen.getAllByRole('row')[1]).getByText(/On file when tracking started/)).toBeTruthy()
  })

  it('an empty log says so (and shows no table), with the footer when the log has a start', () => {
    render(<LicenseHistory history={ok([], '2026-10-01T00:00:00Z')} />)
    expect(screen.getByRole('button', { name: /^Licence history(?! \()/ })).toBeTruthy() // no "(0)"
    open()
    expect(screen.getByText('No licence changes recorded yet.')).toBeTruthy()
    expect(screen.queryByRole('table')).toBeNull()
    expect(screen.getByTestId('license-history-since').textContent).toBe('History since October 1, 2026')
  })

  it('the footer names the earliest change in Manila time and is hidden when the log is empty everywhere', () => {
    const { rerender } = render(<LicenseHistory history={ok([row()], '2026-09-30T17:00:00Z')} />)
    open()
    expect(screen.getByTestId('license-history-since').textContent).toBe('History since October 1, 2026') // 01:00 PHT on 1 Oct
    rerender(<LicenseHistory history={ok([row()], null)} />)
    expect(screen.queryByTestId('license-history-since')).toBeNull()
  })

  it('a failed read shows the fixed text at once (not hidden behind the collapse) and no table or count', () => {
    render(<LicenseHistory history={{ ok: false, error: 'Licence history unavailable' }} />)
    expect(screen.getByRole('status').textContent).toBe('Licence history unavailable')
    expect(screen.queryByRole('button')).toBeNull()
    expect(screen.queryByText('No licence changes recorded yet.')).toBeNull()
  })
})
