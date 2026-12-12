import { afterEach, describe, it, expect, vi } from 'vitest'
import { cleanup, render, screen, fireEvent } from '@testing-library/react'

// Waiting on Accounting is its own hub tab now: the History Log has no checkbox or chip for it, and the tab's filter bar
// pushes to the tab's own path (the path carries the constraint). The tab's CSV export link is waiting-only.

const push = vi.fn()
vi.mock('next/navigation', () => ({
  useRouter: () => ({ push, refresh: vi.fn() }),
  useSearchParams: () => new URLSearchParams('flagged=1&page=3'),
}))
vi.mock('../actions', () => ({ notifyAccountingForIdof: vi.fn() }))
vi.mock('@/app/dashboard/admin/clients/detachments/[id]/idofs/actions', () => ({ markIdofAccountingToday: vi.fn() }))

import { HistoryFilters } from '../HistoryFilters'
import { HistoryTableClient, historyExportHref } from '../HistoryTableClient'
import { parseHistoryFilters } from '@/lib/idof/history-filters'
import type { IdofHistoryRow } from '@/lib/idof/history-row'

afterEach(() => { cleanup(); push.mockReset() })

const WAITING_PATH = '/dashboard/admin/clients/idof/waiting-on-accounting'
const base = parseHistoryFilters({})
const renderFilters = (props: { basePath?: string; initial?: typeof base } = {}) =>
  render(<HistoryFilters clients={[]} detachments={[]} chips={[]} years={[2026]} initial={props.initial ?? base} basePath={props.basePath} />)

describe('IDOF HistoryFilters — Waiting on Accounting tab', () => {
  it('the History Log has no Waiting on Accounting checkbox, and pushes to its own path', () => {
    renderFilters()
    expect(screen.queryByRole('checkbox', { name: /Waiting on Accounting/ })).toBeNull()
    fireEvent.click(screen.getByRole('checkbox', { name: 'Flagged' }))
    fireEvent.click(screen.getByRole('button', { name: 'Apply' }))
    expect(push).toHaveBeenCalledWith('/dashboard/admin/clients/idof?flagged=1')
  })

  it('on the tab: no checkbox, Apply stays on the tab path and never adds waiting=1 (the path is the constraint)', () => {
    renderFilters({ basePath: WAITING_PATH })
    expect(screen.queryByRole('checkbox', { name: /Waiting on Accounting/ })).toBeNull()
    fireEvent.click(screen.getByRole('checkbox', { name: 'Flagged' }))
    fireEvent.click(screen.getByRole('button', { name: 'Apply' }))
    expect(push).toHaveBeenCalledWith(`${WAITING_PATH}?flagged=1`)
  })

  it('on the tab: Apply with no filters and Clear go to the bare tab path', () => {
    renderFilters({ basePath: WAITING_PATH })
    fireEvent.click(screen.getByRole('button', { name: 'Apply' }))
    expect(push).toHaveBeenLastCalledWith(WAITING_PATH)
    fireEvent.click(screen.getByRole('button', { name: 'Clear' }))
    expect(push).toHaveBeenLastCalledWith(WAITING_PATH)
  })
})

describe('IDOF history CSV export link', () => {
  const href = (current: [string, string][], waitingOnly: boolean) => {
    const u = new URL(historyExportHref(current, waitingOnly), 'http://x')
    return { path: u.pathname, q: u.searchParams }
  }
  it('History Log: exports the current filters and does not force waiting', () => {
    const { path, q } = href([['flagged', '1']], false)
    expect(path).toBe('/dashboard/admin/clients/idof/export')
    expect(q.get('view')).toBe('history')
    expect(q.get('flagged')).toBe('1')
    expect(q.has('waiting')).toBe(false)
  })
  it('Waiting tab: exports only waiting rows (waiting=1), keeping the other filters, even over a stray waiting=0', () => {
    const { q } = href([['flagged', '1'], ['waiting', '0']], true)
    expect(q.get('waiting')).toBe('1')
    expect(q.get('flagged')).toBe('1')
    expect(q.get('view')).toBe('history')
  })
  it('the rendered Export CSV link carries waiting=1 only on the tab', () => {
    const { rerender } = render(<HistoryTableClient rows={[]} waitingOnly />)
    expect(new URL(screen.getByRole('link', { name: 'Export CSV' }).getAttribute('href')!, 'http://x').searchParams.get('waiting')).toBe('1')
    rerender(<HistoryTableClient rows={[]} />)
    expect(new URL(screen.getByRole('link', { name: 'Export CSV' }).getAttribute('href')!, 'http://x').searchParams.has('waiting')).toBe(false)
  })
})

describe('IDOF HistoryTableClient — Accounting column', () => {
  const row = (over: Partial<IdofHistoryRow>): IdofHistoryRow => ({
    entryId: 'e1', detachmentId: 'd1', editHref: '/x', site: 'Alpha Makati', client: 'Acme', requestType: 'increase',
    postType: 'permanent', heads: 2, hoursPerDay: 12, startDate: '2026-10-01', displayEndDate: null, year: 2026,
    idofNumber: null, idofType: null, remarks: null, reportedBy: null, receivedBy: null,
    accountingInformedAt: null, accountingInformedBy: null, accountingConfirmedAt: null, accountingConfirmedByName: null, source: 'App', isHistorical: false, flagged: false,
    flagReason: null, missingPaperTrail: false, fromAugmentationReport: false, ...over,
  })

  it('shows Sent / Acknowledged dates read-only (no "today" buttons) in the desktop table', () => {
    render(<HistoryTableClient rows={[row({ accountingInformedAt: '2026-10-29' })]} />)
    const table = screen.getByRole('table')
    expect(table.querySelector('th:nth-child(7)')?.textContent).toBe('Paper trail')
    expect(table.querySelector('th:nth-child(8)')?.textContent).toBe('Accounting')
    const cell = table.querySelector('tbody tr td:nth-child(8)') as HTMLElement
    expect(cell.textContent).toBe('Sent 10-29Acknowledged —')
    expect(cell.querySelector('button')).toBeNull()
  })

  it('names who sent the line in the Sent date title, in the table and the mobile card, without repeating the date', () => {
    const { container } = render(<HistoryTableClient rows={[row({ accountingInformedAt: '2026-10-29', accountingInformedBy: 'Maria Santos' })]} />)
    const titles = Array.from(container.querySelectorAll('[title]')).map((el) => el.getAttribute('title'))
    expect(titles.filter((t) => t === 'Sent to Accounting 2026-10-29 by Maria Santos')).toHaveLength(2)
    expect(screen.queryByText(/Sent 10-29 by/)).toBeNull()
    expect(screen.getByRole('table').querySelector('tbody tr td:nth-child(8)')?.textContent).toBe('Sent 10-29Acknowledged —')
  })

  it('names who at Accounting acknowledged the line in the Acknowledged title, and keeps the plain title without a name', () => {
    const { container } = render(<HistoryTableClient rows={[row({ accountingInformedAt: '2026-10-29', accountingConfirmedAt: '2026-10-30', accountingConfirmedByName: 'Ana Reyes' })]} />)
    const titles = Array.from(container.querySelectorAll('[title]')).map((el) => el.getAttribute('title'))
    expect(titles.filter((t) => t === 'Acknowledged 2026-10-30 by Ana Reyes')).toHaveLength(2)
    cleanup()
    const plain = render(<HistoryTableClient rows={[row({ accountingInformedAt: '2026-10-29', accountingConfirmedAt: '2026-10-30' })]} />)
    expect(plain.container.querySelector('[title="Acknowledged 2026-10-30"]')).not.toBeNull()
    expect(plain.container.querySelector('[title*="Acknowledged 2026-10-30 by"]')).toBeNull()
  })

  it('falls back to the plain Sent title when nobody is on record', () => {
    const { container } = render(<HistoryTableClient rows={[row({ accountingInformedAt: '2026-10-29' })]} />)
    expect(container.querySelector('[title="Sent 2026-10-29"]')).not.toBeNull()
    expect(container.querySelector('[title*=" by "]')).toBeNull()
  })
})
