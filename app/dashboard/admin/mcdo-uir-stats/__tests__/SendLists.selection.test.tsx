import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, fireEvent, cleanup, waitFor } from '@testing-library/react'
import { dialogBtn, dialog } from '@/__tests__/helpers/confirm-dialog'

// "What needs attention": the tick boxes and the bulk bar. Synthetic rows only.
const refresh = vi.hoisted(() => vi.fn())
const bulk = vi.hoisted(() => vi.fn())
const resolve = vi.hoisted(() => vi.fn())
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh }) }))
vi.mock('sonner', async () => (await import('@/__tests__/helpers/sonner-mock')).sonnerMock)
vi.mock('@/lib/monitoring/sentry-lazy', () => ({ addBreadcrumbLazy: vi.fn() }))
vi.mock('@/components/reports/McdoUrlPager', () => ({ default: () => null }))
vi.mock('@/app/dashboard/reports/securityassistant/uir/mcdo/actions', () => ({
  bulkAttentionAction: bulk, retrySend: vi.fn(), resolveUncertain: resolve, clearDuplicate: vi.fn(), sendWithoutTidy: vi.fn(),
}))

import SendLists from '../SendLists'
import { toast } from '@/__tests__/helpers/sonner-mock'
import type { ListKey, ListRow, OverviewData } from '../types'

const row = (id: string): ListRow => ({
  uirId: id, uirRef: `REF-${id}`, storeName: 'A Store', incidentDay: '2026-11-01', filedAt: '2026-11-01T00:00:00Z', colour: 'red', ourType: 'Theft', code: null, sentAt: null, reply: null, attemptId: `att-${id}`,
})
const view = (selected: ListKey, ids: string[], over: Partial<OverviewData['attention']> = {}, canEdit = true): OverviewData => ({
  progress: {} as never, newEnabled: true, backlogEnabled: true, backlogPaused: false, canEdit,
  attention: { counts: { failed: 60, uncertain: 60, duplicates: 60, 'ai-failed': 60, repeats: 60 }, selected, page: 1, pageSize: 25, total: 60, rows: ids.map(row), ...over },
})
const PAGE1 = ['a1', 'a2', 'a3']
const PAGE2 = ['b1', 'b2', 'b3']

beforeEach(() => { refresh.mockReset(); bulk.mockReset(); resolve.mockReset() })
afterEach(cleanup)

describe('SendLists bulk selection', () => {
  it('select-all ticks only this page, and moving to another page starts with nothing ticked (a bulk action must never reach rows the admin cannot see)', () => {
    const { rerender } = render(<SendLists data={view('failed', PAGE1)} />)
    fireEvent.click(screen.getByRole('checkbox', { name: 'Select all on this page' }))
    expect(screen.getByText('3 selected')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('checkbox', { name: 'Select REF-a2' }))   // untick one
    expect(screen.getByText('2 selected')).toBeInTheDocument()

    rerender(<SendLists data={view('failed', PAGE2, { page: 2 })} />)
    expect(screen.queryByText(/\d+ selected/)).not.toBeInTheDocument()
    rerender(<SendLists data={view('failed', PAGE1)} />)   // back on page 1: the old ticks are gone
    expect(screen.queryByText(/\d+ selected/)).not.toBeInTheDocument()

    fireEvent.click(screen.getByRole('checkbox', { name: 'Select REF-a1' }))
    rerender(<SendLists data={view('failed', PAGE1, { pageSize: 50 })} />)   // a new page size also clears
    expect(screen.queryByText(/\d+ selected/)).not.toBeInTheDocument()
  })

  it('Repeats skipped stays read-only: no tick boxes, no bulk bar', () => {
    render(<SendLists data={view('repeats', PAGE1)} />)
    expect(screen.queryAllByRole('checkbox')).toHaveLength(0)
    expect(screen.queryByTestId('mcdo-bulk-bar')).not.toBeInTheDocument()
  })

  it('a viewer who cannot edit sees the tick boxes and the bulk button disabled', () => {
    render(<SendLists data={view('failed', PAGE1, {}, false)} />)
    for (const box of screen.getAllByRole('checkbox')) expect(box).toBeDisabled()
    expect(screen.getAllByRole('button', { name: 'Retry' })[0]).toBeDisabled()
  })

  it('Failed: confirm sends exactly the ticked ids, toasts the counts, then clears the selection', async () => {
    bulk.mockResolvedValue({ ok: true, data: { done: 1, stale: 1, failed: 0 } })
    render(<SendLists data={view('failed', PAGE1)} />)
    fireEvent.click(screen.getByRole('checkbox', { name: 'Select REF-a1' }))
    fireEvent.click(screen.getByRole('checkbox', { name: 'Select REF-a3' }))
    // the bulk button is the one in the bar (row buttons have the same name)
    fireEvent.click(screen.getAllByRole('button', { name: 'Retry' })[0])
    await dialog()
    expect(screen.getByText('Do this to 2 reports?')).toBeInTheDocument()
    fireEvent.click(await dialogBtn('Retry'))
    await waitFor(() => expect(bulk).toHaveBeenCalledWith({ kind: 'failed', uirIds: ['a1', 'a3'], reason: undefined }))
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Done for 1; 1 had already changed.'))
    await waitFor(() => expect(screen.queryByText(/\d+ selected/)).not.toBeInTheDocument())
  })

  it('Uncertain: the bulk call carries the attempt id each ticked row showed', async () => {
    bulk.mockResolvedValue({ ok: true, data: { done: 1, stale: 0, failed: 0 } })
    render(<SendLists data={view('uncertain', PAGE1)} />)
    fireEvent.click(screen.getByRole('checkbox', { name: 'Select REF-a1' }))
    fireEvent.click(screen.getByRole('checkbox', { name: 'Select REF-a3' }))
    fireEvent.click(screen.getAllByRole('button', { name: "Not in McDo's form — send again" })[0])
    await dialog()
    fireEvent.click(await dialogBtn('Send again'))
    await waitFor(() => expect(bulk).toHaveBeenCalledWith({ kind: 'uncertain', uirIds: ['a1', 'a3'], reason: undefined, attemptIds: { a1: 'att-a1', a3: 'att-a3' } }))
  })

  // R2-B1: a repaint that swaps the attempt under a kept tick must not send the new, never-checked attempt.
  it('Uncertain: a tick made on attempt A does not carry over to attempt B after a repaint, and A is never sent for B', async () => {
    bulk.mockResolvedValue({ ok: true, data: { done: 1, stale: 0, failed: 0 } })
    const { rerender } = render(<SendLists data={view('uncertain', PAGE1)} />)
    fireEvent.click(screen.getByRole('checkbox', { name: 'Select REF-a1' }))
    fireEvent.click(screen.getByRole('checkbox', { name: 'Select REF-a2' }))
    expect(screen.getByText('2 selected')).toBeInTheDocument()
    const sentAgain = { ...row('a1'), attemptId: 'att-a1-new' }   // a1 was sent again meanwhile; a2 is unchanged
    rerender(<SendLists data={{ ...view('uncertain', PAGE1), attention: { ...view('uncertain', PAGE1).attention, rows: [sentAgain, row('a2'), row('a3')] } }} />)
    expect(screen.getByText('1 selected')).toBeInTheDocument()
    expect(screen.getByRole('checkbox', { name: 'Select REF-a1' })).not.toBeChecked()
    fireEvent.click(screen.getAllByRole('button', { name: "Not in McDo's form — send again" })[0])
    await dialog()
    fireEvent.click(await dialogBtn('Send again'))
    await waitFor(() => expect(bulk).toHaveBeenCalledWith({ kind: 'uncertain', uirIds: ['a2'], reason: undefined, attemptIds: { a2: 'att-a2' } }))
  })

  // R2-F2: an all-stale run repaints the list without the rows; the confirm must not stay open over an empty selection.
  it('the bulk confirm closes when the selection empties under it', async () => {
    bulk.mockResolvedValue({ error: 'already changed' })
    const { rerender } = render(<SendLists data={view('duplicates', PAGE1)} />)
    fireEvent.click(screen.getByRole('checkbox', { name: 'Select REF-a1' }))
    fireEvent.click(screen.getAllByRole('button', { name: 'Clear duplicate' })[0])
    await dialog()
    fireEvent.change(screen.getByLabelText('Why (a few words)'), { target: { value: 'typed for a1' } })
    fireEvent.click(await dialogBtn('Clear duplicate'))
    await waitFor(() => expect(bulk).toHaveBeenCalledTimes(1))
    rerender(<SendLists data={view('duplicates', ['a2', 'a3'])} />)   // a1 left the list
    await waitFor(() => expect(screen.queryByText(/Do this to/)).not.toBeInTheDocument())
    // R3-F1: the auto-close is a close like any other: the next, different selection starts with an empty reason
    fireEvent.click(screen.getByRole('checkbox', { name: 'Select REF-a2' }))
    fireEvent.click(screen.getAllByRole('button', { name: 'Clear duplicate' })[0])
    await dialog()
    expect(screen.getByLabelText('Why (a few words)')).toHaveValue('')
  })

  // R3-B2: a repaint that puts attempt B under a Resolve dialog opened on attempt A must not let that dialog submit B.
  it('Uncertain: a row Resolve dialog opened on attempt A closes when a repaint brings attempt B, and never submits B', async () => {
    resolve.mockResolvedValue({ ok: true, data: { uirId: 'a1' } })
    const { rerender } = render(<SendLists data={view('uncertain', PAGE1)} />)
    fireEvent.click(screen.getAllByRole('button', { name: 'Resolve' })[0])
    await dialog()
    fireEvent.click(screen.getByLabelText(/It is NOT in the form/))
    const sentAgain = { ...row('a1'), attemptId: 'att-a1-new' }
    rerender(<SendLists data={{ ...view('uncertain', PAGE1), attention: { ...view('uncertain', PAGE1).attention, rows: [sentAgain, row('a2'), row('a3')] } }} />)
    await waitFor(() => expect(screen.queryByLabelText(/It is NOT in the form/)).not.toBeInTheDocument())
    expect(resolve).not.toHaveBeenCalled()
    // a fresh opening is on B and carries B
    fireEvent.click(screen.getAllByRole('button', { name: 'Resolve' })[0])
    await dialog()
    fireEvent.click(screen.getByLabelText(/It is NOT in the form/))
    fireEvent.click(await dialogBtn('Save'))
    await waitFor(() => expect(resolve).toHaveBeenCalledWith('a1', { kind: 'not_sent', attemptId: 'att-a1-new' }))
  })

  // R2-F1: the row button names the attempt the admin saw, so a stale page cannot requeue a newer one.
  it('Uncertain: the row Resolve -> NOT in the form carries the attempt id of that row', async () => {
    resolve.mockResolvedValue({ ok: true, data: { uirId: 'a1' } })
    render(<SendLists data={view('uncertain', PAGE1)} />)
    fireEvent.click(screen.getAllByRole('button', { name: 'Resolve' })[0])
    await dialog()
    fireEvent.click(screen.getByLabelText(/It is NOT in the form/))
    fireEvent.click(await dialogBtn('Save'))
    await waitFor(() => expect(resolve).toHaveBeenCalledWith('a1', { kind: 'not_sent', attemptId: 'att-a1' }))
  })

  it('a cancelled bulk reason does not come back for the next selection (the draft is per opening); a failed submit keeps it', async () => {
    bulk.mockResolvedValueOnce({ error: 'nope' })
    render(<SendLists data={view('duplicates', PAGE1)} />)
    fireEvent.click(screen.getByRole('checkbox', { name: 'Select REF-a1' }))
    fireEvent.click(screen.getAllByRole('button', { name: 'Clear duplicate' })[0])
    await dialog()
    fireEvent.change(screen.getByLabelText('Why (a few words)'), { target: { value: 'first reason' } })
    fireEvent.click(await dialogBtn('Clear duplicate'))
    await waitFor(() => expect(bulk).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(toast.error).toHaveBeenCalled())
    expect(screen.getByLabelText('Why (a few words)')).toHaveValue('first reason')   // failed: text kept for the retry
    fireEvent.click(await dialogBtn('Cancel'))
    await waitFor(() => expect(screen.queryByLabelText('Why (a few words)')).not.toBeInTheDocument())
    fireEvent.click(screen.getByRole('checkbox', { name: 'Select REF-a2' }))
    fireEvent.click(screen.getAllByRole('button', { name: 'Clear duplicate' })[0])
    await dialog()
    expect(screen.getByLabelText('Why (a few words)')).toHaveValue('')
  })

  it('Duplicates: the shared reason is required before anything is sent', async () => {
    bulk.mockResolvedValue({ ok: true, data: { done: 2, stale: 0, failed: 0 } })
    render(<SendLists data={view('duplicates', PAGE1)} />)
    fireEvent.click(screen.getByRole('checkbox', { name: 'Select all on this page' }))
    fireEvent.click(screen.getAllByRole('button', { name: 'Clear duplicate' })[0])
    await dialog()
    fireEvent.click(await dialogBtn('Clear duplicate'))
    expect(await screen.findByText('Say why first.')).toBeInTheDocument()
    expect(bulk).not.toHaveBeenCalled()
    fireEvent.change(screen.getByLabelText('Why (a few words)'), { target: { value: 'matched by mistake' } })
    fireEvent.click(await dialogBtn('Clear duplicate'))
    await waitFor(() => expect(bulk).toHaveBeenCalledWith({ kind: 'duplicates', uirIds: PAGE1, reason: 'matched by mistake' }))
  })
})
