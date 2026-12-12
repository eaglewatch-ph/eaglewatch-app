import { describe, expect, it, vi } from 'vitest'
import { render, screen, within } from '@testing-library/react'
import type { MonthEndListResult, MonthEndRow, MonthEndFilters } from '@/lib/doc201/month-end-list'

vi.mock('next/navigation', () => ({ useSearchParams: () => new URLSearchParams('doc=lesc&page=2') }))
vi.mock('@/lib/use-url-params', () => ({ useUrlParams: () => ({ writeParams: vi.fn(), hrefWith: () => '/x' }) }))
const pickerMounts = vi.hoisted(() => ({ n: 0 }))
vi.mock('@/components/pickers/DetachmentPicker', async () => {
  const React = await import('react')
  function PickerMock() { React.useEffect(() => { pickerMounts.n++ }, []); return <div data-testid="detachment-picker" /> }
  return { default: PickerMock }
})
vi.mock('../../ChasePackButton', () => ({ default: (p: { label: string; href: string }) => <a data-testid="download" href={p.href}>{p.label}</a> }))

import MonthEndListTable, { LIST_ERROR_TEXT, NO_LIST_TEXT } from './MonthEndListTable'

const FILTERS: MonthEndFilters = { docs: null, detachmentId: null, q: '', today: 'all', page: 1 }
const row = (over: Partial<MonthEndRow> = {}): MonthEndRow => ({
  employeeId: 'e1', guardName: 'Ana Cruz', employeeNo: 'G-1', detachmentId: 'd1', detachmentName: 'Alpha', docKey: 'nbi_clearance', recordId: 'r1',
  outstandingExpiry: '2026-10-01', proof: 'expired_record', pendingRenewal: false, today: { kind: 'outstanding' }, movedTo: null, nowAt: 'Alpha', ...over,
})
const ok = (rows: MonthEndRow[], marker: Partial<Extract<MonthEndListResult, { state: 'ok' }>['marker']> = {}): MonthEndListResult => ({
  state: 'ok', total: rows.length, page: 1, rows,
  marker: { method: 'month-end', frozenAt: '2026-12-01T00:20:00Z', rebuiltAt: null, rebuiltByName: null, ...marker },
})
const renderTable = (result: MonthEndListResult, month: string | null = '2026-11') =>
  render(<MonthEndListTable month={month} result={result} filters={FILTERS} detachmentLabel="" today="2026-12-05" downloadBase="/h/2026-11" backHref="/b" profileBase="/p" />)

describe('MonthEndListTable sub-line', () => {
  it('a month-end save reads "Saved ..."', () => {
    renderTable(ok([row()]))
    expect(screen.getByTestId('month-list-subline')).toHaveTextContent(/^Saved Dec 1, 2026/)
  })

  it('a catch-up month says it was rebuilt, not saved at month-end [catches: a reconstructed list presented as a true month-end save]', () => {
    renderTable(ok([row()], { method: 'catch-up' }))
    const line = screen.getByTestId('month-list-subline')
    expect(line).toHaveTextContent('(the month-end run was missed): detachments are as they were on that date')
    expect(line).not.toHaveTextContent(/^Saved/)
  })

  it('a repaired month names who and when, and carries the same caveat as catch-up [catches: a rebuilt list presented as a month-end save]', () => {
    renderTable(ok([row()], { rebuiltAt: '2026-12-09T03:00:00Z', rebuiltByName: 'Ada Admin' }))
    const line = screen.getByTestId('month-list-subline')
    expect(line).toHaveTextContent(/List rebuilt on Dec 9, 2026.* by Ada Admin: names, detachments and .Renewal awaiting check. are as they were on that date, not at month-end/)
    expect(line).not.toHaveTextContent(/^Saved/)
  })
})

describe('MonthEndListTable detachment picker', () => {
  it('remounts when the detachment filter changes by Back/Forward [catches: the picker showing "All detachments" while the table is scoped to one]', () => {
    const el = (detachmentId: string | null) => <MonthEndListTable month="2026-11" result={ok([row()])} filters={{ ...FILTERS, detachmentId }} detachmentLabel="" today="2026-12-05" downloadBase="/h/2026-11" backHref="/b" profileBase="/p" />
    pickerMounts.n = 0
    const { rerender } = render(el(null))
    expect(pickerMounts.n).toBe(1)
    rerender(el('11111111-1111-4111-8111-111111111111'))
    expect(pickerMounts.n).toBe(2)
  })
})

describe('MonthEndListTable states', () => {
  it.each(Object.entries(NO_LIST_TEXT))('no_list %s renders its message and no table [catches: an empty table read as "nobody was outstanding"]', (reason, text) => {
    renderTable({ state: 'no_list', reason: reason as keyof typeof NO_LIST_TEXT })
    expect(screen.getByTestId('month-list-no-list')).toHaveTextContent(text)
    expect(screen.queryByRole('table')).toBeNull()
  })

  it('a failed read renders the unavailable notice and no table, no count', () => {
    renderTable({ state: 'error' })
    expect(screen.getByRole('alert')).toHaveTextContent(LIST_ERROR_TEXT)
    expect(screen.queryByRole('table')).toBeNull()
    expect(screen.queryByTestId('month-list-count')).toBeNull()
  })

  it('an empty result says so; it is never a silent empty table', () => {
    renderTable(ok([]))
    expect(screen.getByTestId('month-list-empty')).toBeInTheDocument()
    expect(screen.queryByRole('table')).toBeNull()
  })
})

describe('MonthEndListTable rows', () => {
  it('shows the saved columns, the grey Today band with its note, and the count line', () => {
    renderTable(ok([
      row(),
      row({ employeeId: 'e2', guardName: 'Ben Ong', docKey: 'lesc', pendingRenewal: true, today: { kind: 'renewed', validTo: '2027-03-01' }, movedTo: 'Bravo' }),
    ]))
    expect(screen.getByRole('heading', { name: 'Outstanding 201 documents — as of end of November 2026' })).toBeInTheDocument()
    expect(screen.getByTestId('month-list-count')).toHaveTextContent('2 documents')
    expect(screen.getByTestId('today-band-header')).toHaveTextContent('Worked out now, not part of the saved list')
    const rows = screen.getAllByRole('row').slice(1)
    expect(within(rows[0]).getByRole('link', { name: 'Ana Cruz' })).toHaveAttribute('href', '/p/e1?tab=documents')
    expect(rows[0]).toHaveTextContent('Still outstanding')
    expect(rows[1]).toHaveTextContent('Renewal awaiting check') // the saved chip
    expect(rows[1]).toHaveTextContent(/Renewed: valid to March 1, 2027/)
    expect(rows[1]).toHaveTextContent('Moved to Bravo')
    expect(screen.getByTestId('download')).toHaveAttribute('href', '/h/2026-11/xlsx?doc=lesc') // the page param is not carried
  })

  it('a deleted employee keeps the saved name and number, reads "Record deleted", and is not linked [catches: a crash or a dead link on a hard-deleted employee]', () => {
    renderTable(ok([row({ employeeId: 'gone', guardName: 'Saved Name', employeeNo: 'G-OLD', today: { kind: 'deleted' } })]))
    const r = screen.getAllByRole('row')[1]
    expect(r).toHaveTextContent('Saved Name')
    expect(r).toHaveTextContent('G-OLD')
    expect(r).toHaveTextContent('Record deleted')
    expect(within(r).queryByRole('link')).toBeNull()
  })

  it('a moved row reads "Moved to <where>" (or "Moved"), neither "Still outstanding" nor "Record deleted" [catches: a transferred guard\'s row mislabelled for the old detachment\'s supervisor]', () => {
    renderTable(ok([
      row({ today: { kind: 'moved' }, movedTo: 'Bravo', nowAt: 'Bravo' }),
      row({ employeeId: 'e2', today: { kind: 'moved' }, movedTo: null, nowAt: null }),
    ]))
    const rows = screen.getAllByRole('row').slice(1)
    expect(rows[0]).toHaveTextContent(/^.*Moved to Bravo/)
    expect(rows[0].textContent?.match(/Moved to Bravo/g)).toHaveLength(1)
    expect(rows[0]).not.toHaveTextContent('Still outstanding')
    expect(rows[0]).not.toHaveTextContent('Record deleted')
    expect(rows[1]).toHaveTextContent('Moved')
    expect(rows[1]).not.toHaveTextContent('Record deleted')
  })

  it('an empty saved name shows "(no name)"', () => {
    renderTable(ok([row({ guardName: '' })]))
    expect(screen.getByRole('link', { name: '(no name)' })).toBeInTheDocument()
  })
})
