import { describe, expect, it, vi, beforeEach } from 'vitest'
import { render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'

const h = vi.hoisted(() => ({
  rebuild: vi.fn(async (_m: string) => ({ ok: true as const, result: 'rebuilt' as const })),
  toast: { success: vi.fn(), warning: vi.fn(), error: vi.fn() },
}))
vi.mock('@/components/dashboard/ListExportMenu', () => ({ ListExportMenu: () => null }))
vi.mock('./month-list-actions', () => ({ rebuildMonthList: h.rebuild }))
vi.mock('sonner', () => ({ toast: h.toast }))
vi.mock('@/lib/ui/safe-refresh', () => ({ useSafeRefresh: () => vi.fn(), noteServerReached: () => false }))
vi.mock('@/lib/monitoring/sentry-lazy', () => ({ addBreadcrumbLazy: vi.fn() }))

import ExpiredHistoryTable from './ExpiredHistoryTable'
import { shapeExpiredHistory } from '@/lib/doc201/expired-history'
import { DOC201_MEDICAL_KEYS } from '@/lib/doc201/expiry'

const BASE = '/dashboard/admin/deployment/expiring-files/history'

// Oct 2026 = frozen before the list existed; Nov = complete; Dec = unavailable; Jan 2027 is the current month (to date).
const FROZEN = { '2026-10': '2026-11-01T00:10:00Z', '2026-11': '2026-12-01T00:20:00Z', '2026-12': '2027-01-01T00:20:00Z' }
const DETAIL = { '2026-11': 'complete', '2026-12': 'unavailable' } as const
const RPC = [
  ...['2026-10', '2026-11', '2026-12', '2027-01'].flatMap((month) => [
    { month, doc_key: 'nbi_clearance', expired_count: 4 },
    { month, doc_key: 'medical_cert', expired_count: 3 },
    { month, doc_key: 'chest_xray', expired_count: 2 },
    { month, doc_key: 'drug_test', expired_count: 0 },
  ]),
]

function renderTable(over: { detail?: Record<string, 'complete' | 'unavailable'>; canEdit?: boolean; detachmentId?: string | null; view?: 'all' | 'clinic'; year?: string } = {}) {
  window.history.replaceState(null, '', '/overview')
  const data = shapeExpiredHistory(RPC, '2026-10-01', '2027-01-20', FROZEN, over.detail ?? DETAIL)
  return render(
    <ExpiredHistoryTable
      label="Expired documents — monthly history"
      data={data}
      today="2027-01-20"
      typeIdByKey={{}}
      initialView={over.view ?? 'all'}
      initialYear={over.year ?? '2026'}
      initialYearExplicit
      isScoped={!!over.detachmentId}
      filename="expired-monthly-history"
      detachmentId={over.detachmentId ?? null}
      canEdit={over.canEdit ?? false}
    />,
  )
}

const row = (name: string) => screen.getAllByRole('row').find((r) => within(r).queryAllByRole('cell')[0]?.textContent === name)!
// month columns of 2026 in the table: Oct, Nov, Dec
const cellsOf = (name: string) => within(row(name)).getAllByRole('cell').slice(1)

beforeEach(() => { vi.clearAllMocks() })

describe('ExpiredHistoryTable month-end list links', () => {
  it('a complete month links its non-zero cells to that month + document; a zero cell, an unavailable month and a pre-list month stay plain', () => {
    renderTable()
    const [oct, nov, dec] = cellsOf('NBI')
    expect(within(nov).getByRole('link')).toHaveAttribute('href', `${BASE}/2026-11?doc=nbi_clearance`)
    expect(within(oct).queryByRole('link')).toBeNull() // before November 2026
    expect(within(dec).queryByRole('link')).toBeNull() // list not saved
    const drug = cellsOf('Drug Test')
    expect(within(drug[1]).queryByRole('link')).toBeNull() // 0 on a complete month: nothing to open
  })

  it('the Total cell links with the view keys, so the count line equals the clicked cell (all docs, and a grouped view)', () => {
    const { unmount } = renderTable()
    const totalAll = cellsOf('Total')[1]
    expect(within(totalAll).getByRole('link')).toHaveAttribute('href', `${BASE}/2026-11`)
    unmount()
    renderTable({ view: 'clinic' })
    const totalClinic = cellsOf('Total')[1]
    expect(within(totalClinic).getByRole('link')).toHaveAttribute('href', `${BASE}/2026-11?doc=${DOC201_MEDICAL_KEYS.join(',')}`)
  })

  it('a scoped table carries its detachment onto every link', () => {
    renderTable({ detachmentId: 'det-1' })
    expect(within(cellsOf('NBI')[1]).getByRole('link')).toHaveAttribute('href', `${BASE}/2026-11?doc=nbi_clearance&det=det-1`)
    expect(within(cellsOf('Total')[1]).getByRole('link')).toHaveAttribute('href', `${BASE}/2026-11?det=det-1`)
  })

  it('the current month never links, even if a marker named it', () => {
    renderTable({ year: '2027', detail: { ...DETAIL, '2027-01': 'complete' } })
    expect(within(row('NBI')).queryAllByRole('link').filter((a) => a.getAttribute('href')?.includes('/2027-01'))).toHaveLength(0)
  })

  it('an unavailable month says so in its header lock title', () => {
    renderTable()
    const locks = screen.getAllByTestId('frozen-month-lock')
    expect(locks.map((l) => l.getAttribute('title'))).toEqual([
      'Frozen 1 Nov 2026 — this month no longer changes',
      'Frozen 1 Dec 2026 — this month no longer changes',
      'Frozen 1 Jan 2027 — this month no longer changes. List not saved for this month',
    ])
  })

  it('shows the "List available from November 2026" footnote once, only while pre-November months are on screen', () => {
    const { unmount } = renderTable()
    expect(screen.getAllByText('List available from November 2026')).toHaveLength(1)
    unmount()
    renderTable({ year: '2027' })
    expect(screen.queryByText('List available from November 2026')).toBeNull()
  })
})

describe('ExpiredHistoryTable unsaved-list note', () => {
  it('names the month and offers Rebuild only to editors', () => {
    const { unmount } = renderTable({ canEdit: true })
    const note = screen.getByTestId('month-list-unsaved-note')
    expect(note).toHaveTextContent('The list for December 2026 could not be saved; the totals are safe.')
    expect(within(note).getByRole('button', { name: 'Rebuild the list' })).toBeInTheDocument()
    unmount()
    renderTable({ canEdit: false })
    expect(screen.getByTestId('month-list-unsaved-note')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Rebuild the list' })).toBeNull()
  })

  it('is absent when no month is unavailable', () => {
    renderTable({ detail: { '2026-11': 'complete' } })
    expect(screen.queryByTestId('month-list-unsaved-note')).toBeNull()
  })

  it('Rebuild calls the action for that month and reports the result; "busy" is a warning, never a success', async () => {
    renderTable({ canEdit: true })
    await userEvent.click(screen.getByRole('button', { name: 'Rebuild the list' }))
    expect(h.rebuild).toHaveBeenCalledWith('2026-12')
    expect(h.toast.success).toHaveBeenCalledWith('The list for December 2026 was rebuilt.')
    h.rebuild.mockResolvedValueOnce({ ok: true, result: 'busy' } as never)
    await userEvent.click(screen.getByRole('button', { name: 'Rebuild the list' }))
    expect(h.toast.success).toHaveBeenCalledTimes(1)
    expect(h.toast.warning).toHaveBeenCalledWith(expect.stringContaining('running right now'))
  })
})
