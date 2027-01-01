// The Supervisors tab loads on demand instead of on every detachment page
// view. That trades a guarantee away — a server component re-rendered whenever
// revalidatePath() fired, and a client panel holding its own state does not —
// so the refresh contract is pinned here:
//
//   inactive tab  → never loads
//   becomes active → loads once
//   page re-renders (new renderKey) while visible → refetches in place
//   page re-renders while hidden  → refetches on the next open, not before
//
// The middle two are what keep an allowance edit (upsertAllowance and friends
// all call revalidatePath) visible without a manual reload.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, cleanup, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { TabActive } from '@/components/master-lists/TabActive'
import { loadFailedText } from '@/lib/ui/failure-text'
import SupervisorsTab from '@/app/dashboard/admin/clients/detachments/[id]/supervisors-tab/SupervisorsTab'

const loadSupervisorsTab = vi.hoisted(() => vi.fn())

// The promotion order strip loads by itself and has its own test.
vi.mock('@/components/promotion-order/OrderStatusStrip', () => ({ default: () => null }))
vi.mock('@/app/dashboard/admin/clients/detachments/[id]/supervisors-tab/load-actions', () => ({
  loadSupervisorsTab,
}))

// The three panels are exercised by their own surfaces; this test is about the
// loader's fetch contract, so they are stubbed down to something identifiable.
vi.mock('@/app/dashboard/admin/clients/detachments/[id]/supervisors-tab/PeopleTable', () => ({
  default: ({ data }: { data: { today: string; rows: { full_name: string }[] } }) => (
    <><div data-testid="assign-table">{data.today}</div><div data-testid="allowance-table">{data.rows.map((r) => r.full_name).join(',')}</div></>
  ),
}))
vi.mock('@/app/dashboard/admin/clients/detachments/[id]/supervisors-tab/ChangesList', () => ({
  default: ({ audit }: { audit: unknown[] }) => <div data-testid="audit-panel">{audit.length}</div>,
}))
vi.mock('@/app/dashboard/admin/clients/detachments/[id]/supervisors-tab/DayOffCard', () => ({ default: () => null }))

const payload = (name: string) => ({
  today: '2026-08-27',
  supervisors: [],
  assignedSupervisors: [],
  rows: [{ full_name: name }],
  headcount: { ds_count: 1, ns_count: 1 },
  tiers: [],
  audit: [],
})

function Panel({ active, renderKey }: { active: boolean; renderKey: string }) {
  return (
    <TabActive active={active}>
      <SupervisorsTab detachmentId="det-1" renderKey={renderKey} canEdit />
    </TabActive>
  )
}

beforeEach(() => {
  loadSupervisorsTab.mockReset()
  loadSupervisorsTab.mockResolvedValue(payload('Yadise, Sedi C.'))
})
afterEach(cleanup)

describe('Supervisors tab on-demand load', () => {
  it('does not query anything while its tab is hidden', () => {
    render(<Panel active={false} renderKey="r1" />)
    expect(loadSupervisorsTab).not.toHaveBeenCalled()
  })

  it('loads once when the tab is opened, and not again on re-render', async () => {
    const { rerender } = render(<Panel active={false} renderKey="r1" />)
    rerender(<Panel active renderKey="r1" />)

    expect(await screen.findByTestId('allowance-table')).toHaveTextContent('Yadise, Sedi C.')
    expect(loadSupervisorsTab).toHaveBeenCalledTimes(1)
    expect(loadSupervisorsTab).toHaveBeenCalledWith('det-1')

    rerender(<Panel active renderKey="r1" />)
    rerender(<Panel active renderKey="r1" />)
    expect(loadSupervisorsTab).toHaveBeenCalledTimes(1)
  })

  it('refetches in place when the page re-renders while the tab is visible', async () => {
    const { rerender } = render(<Panel active renderKey="r1" />)
    expect(await screen.findByTestId('allowance-table')).toHaveTextContent('Yadise, Sedi C.')

    // What revalidatePath() produces: a fresh server render of the page.
    loadSupervisorsTab.mockResolvedValue(payload('Puzuse, Gulegu D.'))
    rerender(<Panel active renderKey="r2" />)

    await waitFor(() =>
      expect(screen.getByTestId('allowance-table')).toHaveTextContent('Puzuse, Gulegu D.'),
    )
    expect(loadSupervisorsTab).toHaveBeenCalledTimes(2)
  })

  it('defers a re-render refetch until the tab is reopened', async () => {
    const { rerender } = render(<Panel active renderKey="r1" />)
    await screen.findByTestId('allowance-table')
    expect(loadSupervisorsTab).toHaveBeenCalledTimes(1)

    // Hidden: a new render of the page must not cost a query.
    rerender(<Panel active={false} renderKey="r2" />)
    expect(loadSupervisorsTab).toHaveBeenCalledTimes(1)

    loadSupervisorsTab.mockResolvedValue(payload('Zuvogu, Tilera G.'))
    rerender(<Panel active renderKey="r2" />)
    await waitFor(() =>
      expect(screen.getByTestId('allowance-table')).toHaveTextContent('Zuvogu, Tilera G.'),
    )
    expect(loadSupervisorsTab).toHaveBeenCalledTimes(2)
  })

  it('offers a retry when the load fails, and does not retry on its own', async () => {
    loadSupervisorsTab.mockRejectedValue(new Error('You do not have access to this detachment.'))
    render(<Panel active renderKey="r1" />)

    expect(await screen.findByText(loadFailedText('the Supervisors tab'))).toBeInTheDocument()
    expect(loadSupervisorsTab).toHaveBeenCalledTimes(1)

    loadSupervisorsTab.mockResolvedValue(payload('Cevo, Divoti D.'))
    await userEvent.click(screen.getByRole('button', { name: 'Try again' }))

    expect(await screen.findByTestId('allowance-table')).toHaveTextContent('Cevo, Divoti D.')
    expect(loadSupervisorsTab).toHaveBeenCalledTimes(2)
  })

  it('keeps the last good table up when a refresh fails', async () => {
    const { rerender } = render(<Panel active renderKey="r1" />)
    expect(await screen.findByTestId('allowance-table')).toHaveTextContent('Yadise, Sedi C.')

    loadSupervisorsTab.mockRejectedValue(new Error('network'))
    rerender(<Panel active renderKey="r2" />)

    await waitFor(() => expect(screen.getByText(/refreshing them failed/)).toBeInTheDocument())
    expect(screen.getByTestId('allowance-table')).toHaveTextContent('Yadise, Sedi C.')
  })
})
