import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { render, screen, fireEvent, cleanup, waitFor } from '@testing-library/react'
import { stubPing, resetSafeRefresh, settleProbes } from '@/__tests__/helpers/safe-refresh'
import { OFFLINE_TOAST_TEXT, SAFE_REFRESH_TOAST_ID } from '@/lib/ui/safe-refresh'
import { deferred, dialog, dialogBtn } from '@/__tests__/helpers/confirm-dialog'

vi.mock('sonner', async () => (await import('@/__tests__/helpers/sonner-mock')).sonnerMock)
import { toast } from '@/__tests__/helpers/sonner-mock'
const { mark, undo, refresh, breadcrumb } = vi.hoisted(() => ({ mark: vi.fn(), undo: vi.fn(), refresh: vi.fn(), breadcrumb: vi.fn() }))
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh, push: vi.fn() }) }))
vi.mock('./review-actions', () => ({ markShiftChangesReviewed: mark, undoShiftChangeReview: undo }))
vi.mock('@/lib/monitoring/sentry-lazy', () => ({ addBreadcrumbLazy: breadcrumb }))

import ShiftChangesTable from './ShiftChangesTable'
import { FORMER_REVIEWER_NAME, type ShiftChangeRow } from '@/lib/shift-audit/shift-change-feed'

const SEEN = '2026-10-06T01:00:00.5+00:00'
const base: ShiftChangeRow = {
  id: 'a1', changedAt: '2026-10-05T02:00:00Z', detachmentId: 'd1', detachmentName: 'Alpha Store', detachmentFound: true,
  detachmentCode: 'C-1', clientName: 'Client A', changer: { name: 'Santos, Sally', kind: 'sa' },
  changes: [{ field: 'duty_ds_start', label: 'Day shift start', from: '06:00', to: '07:00' }],
  reviewable: true, review: null, newTimes: {},
}
const reviewedRow: ShiftChangeRow = {
  ...base, id: 'a2',
  review: { reviewedAt: SEEN, reviewedBy: 'u1', reviewerName: 'Adam Admin' },
}
const adminRow: ShiftChangeRow = { ...base, id: 'a3', changer: { name: 'Adam', kind: 'admin' }, reviewable: false }

let ping: ReturnType<typeof stubPing>
beforeEach(() => {
  ping = stubPing() // the recovery refresh probes /api/public/ping first: the server answers unless a test flips it
  mark.mockResolvedValue({ ok: true, reviewed: 1, alreadyReviewed: 0 }); undo.mockResolvedValue({ ok: true })
})
afterEach(() => { cleanup(); resetSafeRefresh(); vi.clearAllMocks(); vi.unstubAllGlobals() })

describe('ShiftChangesTable', () => {
  it('renders the detachment link, changer, old → new; Mark reviewed only on rows that need it', () => {
    render(<ShiftChangesTable rows={[base, reviewedRow, adminRow]} canReview />)
    expect(screen.getAllByRole('link', { name: 'Alpha Store' })[0].getAttribute('href')).toBe('/dashboard/admin/clients/detachments/d1')
    expect(screen.getAllByText('Santos, Sally').length).toBeGreaterThan(0)
    expect(screen.getAllByText('06:00').length).toBeGreaterThan(0)
    expect(screen.getAllByRole('button', { name: /^Mark reviewed/ })).toHaveLength(1)
    expect(screen.getByText(/Reviewed by Adam Admin/)).toBeTruthy()
    expect(screen.getAllByRole('button', { name: /^Undo/ })).toHaveLength(1)
  })

  it('marks only hours that differ from the order, and an unread order says so', () => {
    const { container } = render(
      <ShiftChangesTable
        rows={[base, { ...base, id: 'a2' }, { ...base, id: 'a3' }]}
        canReview={false}
        hourChecks={{
          a1: [{ shift: 'ds', hours: 10, rates: [12], differs: true }],
          a2: [{ shift: 'ns', hours: 12, rates: [12], differs: false }],
          a3: [{ shift: 'ds', hours: 10, rates: null, differs: false }],
        }}
      />,
    )
    const cells = [...container.querySelectorAll('tbody tr')].map((tr) => tr.querySelectorAll('td')[4].textContent)
    expect(cells).toEqual(['Day: 10 h · order 12 hDiffers', 'Night: 12 h · order 12 h', 'Day: 10 h · could not check'])
  })

  it('a viewer without Clients edit sees the state but no buttons', () => {
    render(<ShiftChangesTable rows={[base, reviewedRow]} canReview={false} />)
    expect(screen.queryByRole('button', { name: /Mark reviewed|Undo|Mark all/ })).toBeNull()
    expect(screen.getByText(/Reviewed by Adam Admin/)).toBeTruthy()
  })

  it('a review whose reviewer account is gone reads "Reviewed by a former user", mid-sentence and lower-case', () => {
    const gone: ShiftChangeRow = { ...reviewedRow, review: { reviewedAt: SEEN, reviewedBy: null, reviewerName: FORMER_REVIEWER_NAME } }
    const { container } = render(<ShiftChangesTable rows={[gone]} canReview={false} />)
    const cell = container.querySelector('tbody td:last-child') as HTMLElement
    expect(cell.textContent).toMatch(/^Reviewed by a former user · /)
    expect(cell.textContent).not.toMatch(/A former user/)
  })

  it('Mark reviewed: one call with that id, one refresh, one write at a time', async () => {
    const slow = deferred<{ ok: true; reviewed: number; alreadyReviewed: number }>()
    mark.mockReturnValue(slow.promise)
    render(<ShiftChangesTable rows={[base, { ...base, id: 'a9' }]} canReview />)
    const [first, second] = screen.getAllByRole('button', { name: /^Mark reviewed/ }) as HTMLButtonElement[]
    fireEvent.click(first)
    expect(first.disabled).toBe(true)
    expect(second.disabled).toBe(true)
    fireEvent.click(first)
    expect(mark).toHaveBeenCalledTimes(1)
    expect(mark).toHaveBeenCalledWith(['a1'])
    slow.resolve({ ok: true, reviewed: 1, alreadyReviewed: 0 })
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
    expect(screen.getByRole('status').textContent).toBe('Marked 1 change reviewed.')
  })

  it('Undo passes the revision seen, unchanged', async () => {
    render(<ShiftChangesTable rows={[reviewedRow]} canReview />)
    fireEvent.click(screen.getByRole('button', { name: /^Undo/ }))
    await waitFor(() => expect(undo).toHaveBeenCalledWith('a2', SEEN))
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
  })

  it('Undo sends the loader\'s microsecond timestamp byte-for-byte (never through Date)', async () => {
    const micro = '2026-10-06T01:00:00.123456+00:00'
    render(<ShiftChangesTable rows={[{ ...reviewedRow, review: { reviewedAt: micro, reviewedBy: 'u1', reviewerName: 'Adam Admin' } }]} canReview />)
    fireEvent.click(screen.getByRole('button', { name: /^Undo/ }))
    await waitFor(() => expect(undo).toHaveBeenCalledTimes(1))
    expect(undo.mock.calls[0][1]).toBe(micro)
    expect(new Date(micro).toISOString()).not.toBe(micro) // the round-trip WOULD have changed it
  })

  it('Undo of an already-undone review says so', async () => {
    undo.mockResolvedValue({ ok: true, alreadyUndone: true })
    render(<ShiftChangesTable rows={[reviewedRow]} canReview />)
    fireEvent.click(screen.getByRole('button', { name: /^Undo/ }))
    await waitFor(() => expect(screen.getByRole('status').textContent).toBe('Already undone by another admin.'))
    expect(refresh).toHaveBeenCalledTimes(1)
  })

  it('a returned failure shows the action text and does not refresh; a rejection shows the fixed sentence, breadcrumb, ONE refresh', async () => {
    mark.mockResolvedValueOnce({ ok: false, error: 'No edit access to Clients.' })
    render(<ShiftChangesTable rows={[base]} canReview />)
    fireEvent.click(screen.getByRole('button', { name: /^Mark reviewed/ }))
    await waitFor(() => expect(screen.getByRole('status').textContent).toBe('No edit access to Clients.'))
    await settleProbes()
    expect(refresh).not.toHaveBeenCalled()
    mark.mockRejectedValueOnce(new Error('socket hang up'))
    await waitFor(() => expect((screen.getByRole('button', { name: /^Mark reviewed/ }) as HTMLButtonElement).disabled).toBe(false))
    fireEvent.click(screen.getByRole('button', { name: /^Mark reviewed/ }))
    await waitFor(() => expect(screen.getByRole('status').textContent).toBe('Mark reviewed failed — check your connection and try again. It may already be marked.'))
    expect(screen.getByRole('status').textContent).not.toContain('socket hang up')
    expect(breadcrumb).toHaveBeenCalledWith('action.rejected', 'shift-review:mark')
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
  })

  it('a rejection with the server unreachable: no refresh, the connection toast is shown, the fixed sentence stays; a returned failure after it still refreshes once (owed)', async () => {
    ping.setReachable(false)
    mark.mockRejectedValueOnce(new Error('socket hang up'))
    render(<ShiftChangesTable rows={[base]} canReview />)
    fireEvent.click(screen.getByRole('button', { name: /^Mark reviewed/ }))
    const FIXED = 'Mark reviewed failed — check your connection and try again. It may already be marked.'
    await waitFor(() => expect(screen.getByRole('status').textContent).toBe(FIXED))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(OFFLINE_TOAST_TEXT, expect.objectContaining({ id: SAFE_REFRESH_TOAST_ID })))
    await waitFor(() => expect((screen.getByRole('button', { name: /^Mark reviewed/ }) as HTMLButtonElement).disabled).toBe(false))
    await settleProbes()
    expect(refresh).not.toHaveBeenCalled()
    expect(screen.getByRole('status').textContent).toBe(FIXED)
    // the server is back; the retry comes back with a returned failure (nothing revalidated): the owed refresh still runs
    ping.setReachable(true)
    mark.mockResolvedValueOnce({ ok: false, error: 'No edit access to Clients.' })
    fireEvent.click(screen.getByRole('button', { name: /^Mark reviewed/ }))
    await waitFor(() => expect(screen.getByRole('status').textContent).toBe('No edit access to Clients.'))
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
  })

  it('a rejected Undo uses the Undo sentence and breadcrumb, one refresh', async () => {
    undo.mockRejectedValueOnce(new Error('boom'))
    render(<ShiftChangesTable rows={[reviewedRow]} canReview />)
    fireEvent.click(screen.getByRole('button', { name: /^Undo/ }))
    await waitFor(() => expect(screen.getByRole('status').textContent).toBe('Undo failed — check your connection and try again. It may already be undone.'))
    expect(breadcrumb).toHaveBeenCalledWith('action.rejected', 'shift-review:undo')
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
  })

  it('Mark all shown reviewed (n) asks first, then sends only the rows that need review', async () => {
    mark.mockResolvedValue({ ok: true, reviewed: 2, alreadyReviewed: 0 })
    render(<ShiftChangesTable rows={[base, { ...base, id: 'a9' }, reviewedRow, adminRow]} canReview />)
    fireEvent.click(screen.getByRole('button', { name: 'Mark all shown reviewed (2)' }))
    expect(mark).not.toHaveBeenCalled()
    expect(await dialog()).toHaveTextContent('2 shift-time changes')
    fireEvent.click(await dialogBtn('Mark reviewed'))
    await waitFor(() => expect(mark).toHaveBeenCalledWith(['a1', 'a9']))
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
    expect(toast.success).toHaveBeenCalledWith('Marked 2 changes reviewed.')
  })

  it('the success copy states only what the server reported, not how many were sent', async () => {
    // 3 sent; 1 newly reviewed, 1 reviewed by another admin first, 1 deleted meanwhile.
    mark.mockResolvedValue({ ok: true, reviewed: 1, alreadyReviewed: 1 })
    render(<ShiftChangesTable rows={[base, { ...base, id: 'a8' }, { ...base, id: 'a9' }]} canReview />)
    fireEvent.click(screen.getByRole('button', { name: 'Mark all shown reviewed (3)' }))
    fireEvent.click(await dialogBtn('Mark reviewed'))
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
    const text = screen.getByRole('status').textContent ?? ''
    expect(text).toBe('Marked 1 change reviewed. 1 was already reviewed by another admin. 1 change no longer exists.')
    expect(text).not.toContain('Marked 3')
  })

  it('when the server reviewed nothing the copy does not claim a mark', async () => {
    mark.mockResolvedValue({ ok: true, reviewed: 0, alreadyReviewed: 0 })
    render(<ShiftChangesTable rows={[base]} canReview />)
    fireEvent.click(screen.getByRole('button', { name: /^Mark reviewed/ }))
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
    const text = screen.getByRole('status').textContent ?? ''
    expect(text).toBe('1 change no longer exists.')
    expect(toast.success).not.toHaveBeenCalled()
  })

  it('hides the bulk button when nothing shown needs review', () => {
    render(<ShiftChangesTable rows={[reviewedRow, adminRow]} canReview />)
    expect(screen.queryByRole('button', { name: /Mark all shown reviewed/ })).toBeNull()
  })

  it('action buttons carry the tap-target class', () => {
    render(<ShiftChangesTable rows={[base, reviewedRow]} canReview />)
    for (const b of screen.getAllByRole('button')) expect(b.className).toContain('min-h-[44px]')
  })
})
