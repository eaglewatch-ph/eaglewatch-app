import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest'
import { use, useState } from 'react'
import { render, screen, fireEvent, cleanup, waitFor, act } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { deferred, nextRedirect, dialog, dialogBtn, clickWhenEnabled, confirmBtn } from '@/__tests__/helpers/confirm-dialog'

vi.mock('sonner', async () => (await import('@/__tests__/helpers/sonner-mock')).sonnerMock)
import { toast } from '@/__tests__/helpers/sonner-mock'
import { resetSafeRefresh, stubPing } from '@/__tests__/helpers/safe-refresh'

const { refresh, push, actions } = vi.hoisted(() => ({
  refresh: vi.fn(),
  push: vi.fn(),
  actions: {
    resolveNonConformingTag: vi.fn(),
    reopenNonConformingTag: vi.fn(),
    deleteNonConformingTag: vi.fn(),
    resolveNonConformingTagsBulk: vi.fn(),
    deleteNonConformingTagsBulk: vi.fn(),
  },
}))
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh, push }) }))
vi.mock('../actions', () => actions)

window.matchMedia ??= ((query: string) => ({
  matches: false, media: query, onchange: null,
  addListener: vi.fn(), removeListener: vi.fn(),
  addEventListener: vi.fn(), removeEventListener: vi.fn(), dispatchEvent: vi.fn(),
})) as unknown as typeof window.matchMedia

import NonConformingTagsTable, { type TagRow } from '../NonConformingTagsTable'

const row = (id: string, label: string): TagRow => ({
  id, employee_id: 'emp-1', label_text: label, tag_date: '2026-05-01', target_date: '2026-05-03',
  resolved_at: null, tagged_by_name: 'Admin', blocks_assignment_orders: false,
})
const A = row('t1', 'Uniform A')
const B = row('t2', 'Uniform B')
const C = row('t3', 'Uniform C')
const NOW = Date.parse('2026-05-04T10:00:00Z')

const renderTable = (rows: TagRow[]) =>
  render(<NonConformingTagsTable rows={rows} variant="page" canEdit showBulkActions nowMs={NOW} />)

// Delete lives in the row's "Action ···" menu. Every row renders a phone card (first menu) and a table row (second).
const menuTrigger = (labelText: string) => screen.getAllByRole('button', { name: `Action ··· for ${labelText}` })[0]
const rowDelete = async (labelText: string) => {
  await userEvent.setup().click(menuTrigger(labelText))
  await userEvent.setup().click(await screen.findByRole('menuitem', { name: 'Delete' }))
}
const openDeleteFor = async (labelText: string, rows: TagRow[] = [A, B]) => {
  renderTable(rows)
  await rowDelete(labelText)
}
// idx 1.. are the rows in render order (idx 0 was select-all); the first match of each tick is the phone card's.
const LABELS = ['Uniform A', 'Uniform B', 'Uniform C']
const selectRows = (...idx: number[]) => idx.forEach((i) => fireEvent.click(screen.getAllByRole('checkbox', { name: `Select ${LABELS[i - 1]}`, hidden: true })[0]))
const openBulkDelete = (rows: TagRow[], pick: number[]) => {
  renderTable(rows)
  selectRows(...pick)
  fireEvent.click(screen.getByRole('button', { name: 'Delete Selected' }))
}

beforeEach(() => {
  vi.clearAllMocks()
  stubPing()
  window.confirm = vi.fn(() => true)
  actions.deleteNonConformingTag.mockResolvedValue({ ok: true })
  actions.deleteNonConformingTagsBulk.mockResolvedValue({ ok: true, affected: 2 })
})
afterEach(() => { cleanup(); resetSafeRefresh(); vi.unstubAllGlobals() })

describe('NonConformingTagsTable single delete confirmation', () => {
  it('opens an in-app alertdialog, never window.confirm, and does nothing yet', async () => {
    await openDeleteFor('Uniform B')
    expect(await dialog()).toHaveTextContent('Delete this non-conforming tag?')
    expect(await dialog()).toHaveTextContent('This cannot be undone.')
    expect(window.confirm).not.toHaveBeenCalled()
    expect(actions.deleteNonConformingTag).not.toHaveBeenCalled()
  })

  it('Cancel runs nothing', async () => {
    await openDeleteFor('Uniform B')
    fireEvent.click(await dialogBtn('Cancel'))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(actions.deleteNonConformingTag).not.toHaveBeenCalled()
    expect(refresh).not.toHaveBeenCalled()
    expect(toast.success).not.toHaveBeenCalled()
  })

  it('Confirm deletes the clicked row only, toasts and refreshes once', async () => {
    await openDeleteFor('Uniform B')
    fireEvent.click(await dialogBtn('Delete'))
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Tag deleted'))
    expect(actions.deleteNonConformingTag).toHaveBeenCalledTimes(1)
    expect(actions.deleteNonConformingTag).toHaveBeenCalledWith('t2')
    expect(refresh).toHaveBeenCalledTimes(1)
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
  })

  it('stays pending on a slow server: buttons disabled, no second call', async () => {
    const d = deferred<{ ok: true }>()
    actions.deleteNonConformingTag.mockReturnValue(d.promise)
    await openDeleteFor('Uniform B')
    fireEvent.click(await dialogBtn('Delete'))
    const pendingBtn = await screen.findByRole('button', { name: 'Deleting…' })
    expect(pendingBtn).toBeDisabled()
    expect(screen.getByRole('button', { name: 'Cancel' })).toBeDisabled()
    fireEvent.click(pendingBtn)
    expect(actions.deleteNonConformingTag).toHaveBeenCalledTimes(1)
    expect(toast.success).not.toHaveBeenCalled()
    d.resolve({ ok: true })
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Tag deleted'))
  })

  it('a returned { error } toasts it, keeps the inline error, closes, and a retry can succeed', async () => {
    actions.deleteNonConformingTag.mockResolvedValueOnce({ error: 'Could not delete' })
    await openDeleteFor('Uniform B')
    fireEvent.click(await dialogBtn('Delete'))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Could not delete'))
    expect(await screen.findByText('Could not delete')).toBeInTheDocument()
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(refresh).not.toHaveBeenCalled()
    expect(toast.success).not.toHaveBeenCalled()

    await waitFor(() => expect(menuTrigger('Uniform B')).toBeEnabled())
    await rowDelete('Uniform B')
    await clickWhenEnabled(confirmBtn('Delete'))
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Tag deleted'))
    expect(actions.deleteNonConformingTag).toHaveBeenCalledTimes(2)
  })

  it('a REJECTED call toasts the connection message, keeps the inline one, refreshes once, closes, and a retry works', async () => {
    actions.deleteNonConformingTag.mockRejectedValueOnce(new Error('Failed to find Server Action'))
    await openDeleteFor('Uniform B')
    fireEvent.click(await dialogBtn('Delete'))
    const msg = 'Delete failed — check your connection and try again.'
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(msg))
    expect(await screen.findByText(msg)).toBeInTheDocument()
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(toast.success).not.toHaveBeenCalled()

    await waitFor(() => expect(menuTrigger('Uniform B')).toBeEnabled())
    await rowDelete('Uniform B')
    await clickWhenEnabled(confirmBtn('Delete'))
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Tag deleted'))
  })

  it('a NEXT_REDIRECT rejection toasts nothing, sets no inline error, and leaks no rejection', async () => {
    const leaked = vi.fn()
    process.on('unhandledRejection', leaked)
    actions.deleteNonConformingTag.mockRejectedValueOnce(nextRedirect())
    await openDeleteFor('Uniform B')
    fireEvent.click(await dialogBtn('Delete'))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    await new Promise((r) => setTimeout(r, 0))
    process.off('unhandledRejection', leaked)
    expect(actions.deleteNonConformingTag).toHaveBeenCalledTimes(1)
    expect(toast.error).not.toHaveBeenCalled()
    expect(toast.success).not.toHaveBeenCalled()
    expect(screen.queryByText(/check your connection/)).toBeNull()
    expect(leaked).not.toHaveBeenCalled()
  })
})

describe('NonConformingTagsTable bulk delete confirmation', () => {
  it('opens an in-app alertdialog with the selected count, never window.confirm, and does nothing yet', async () => {
    openBulkDelete([A, B, C], [1, 3])
    expect(await dialog()).toHaveTextContent('Delete 2 tag(s)?')
    expect(await dialog()).toHaveTextContent('This cannot be undone.')
    expect(window.confirm).not.toHaveBeenCalled()
    expect(actions.deleteNonConformingTagsBulk).not.toHaveBeenCalled()
  })

  it('Cancel runs nothing and keeps the selection', async () => {
    openBulkDelete([A, B], [1, 2])
    fireEvent.click(await dialogBtn('Cancel'))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(actions.deleteNonConformingTagsBulk).not.toHaveBeenCalled()
    expect(screen.getByText('2 selected')).toBeInTheDocument()
  })

  it('captures the selection at click time: the dialog count equals the array sent', async () => {
    openBulkDelete([A, B, C], [1, 2])
    expect(await dialog()).toHaveTextContent('Delete 2 tag(s)?')
    // Selection changes behind the modal after the click must not leak into the call.
    selectRows(3)
    expect(await dialog()).toHaveTextContent('Delete 2 tag(s)?')
    fireEvent.click(await dialogBtn('Delete'))
    await waitFor(() => expect(actions.deleteNonConformingTagsBulk).toHaveBeenCalledTimes(1))
    expect(actions.deleteNonConformingTagsBulk).toHaveBeenCalledWith(['t1', 't2'])
  })

  it('stays pending on a slow server: buttons disabled, no second call', async () => {
    const d = deferred<{ ok: true; affected: number }>()
    actions.deleteNonConformingTagsBulk.mockReturnValue(d.promise)
    openBulkDelete([A, B], [1, 2])
    fireEvent.click(await dialogBtn('Delete'))
    const pendingBtn = await screen.findByRole('button', { name: 'Deleting…' })
    expect(pendingBtn).toBeDisabled()
    expect(screen.getByRole('button', { name: 'Cancel' })).toBeDisabled()
    fireEvent.click(pendingBtn)
    expect(actions.deleteNonConformingTagsBulk).toHaveBeenCalledTimes(1)
    d.resolve({ ok: true, affected: 2 })
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Deleted 2 tags'))
  })

  it('Delete Selected cannot fire while a bulk resolve is pending: the bar stays locked until it settles', async () => {
    // The bar used to be released as soon as the resolve started, so Delete Selected could open and delete the same tags mid-resolve.
    const d = deferred<{ ok: true; affected: number }>()
    actions.resolveNonConformingTagsBulk.mockReturnValue(d.promise)
    renderTable([A, B])
    selectRows(1, 2)
    fireEvent.click(screen.getByRole('button', { name: 'Resolve Selected' }))
    await waitFor(() => expect(actions.resolveNonConformingTagsBulk).toHaveBeenCalledTimes(1))
    const del = screen.getByRole('button', { name: 'Delete Selected' })
    expect(del).toBeDisabled()
    fireEvent.click(del)
    expect(screen.queryByRole('alertdialog')).toBeNull()
    expect(actions.deleteNonConformingTagsBulk).not.toHaveBeenCalled()
    d.resolve({ ok: true, affected: 2 })
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Delete Selected' })).toBeNull())
  })

  it('success toasts the COMPLETED count, clears the selection and refreshes once', async () => {
    openBulkDelete([A, B], [1, 2])
    fireEvent.click(await dialogBtn('Delete'))
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Deleted 2 tags'))
    expect(refresh).toHaveBeenCalledTimes(1)
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Delete Selected' })).toBeNull())
  })

  it('a single completed delete reads "Deleted 1 tag"', async () => {
    actions.deleteNonConformingTagsBulk.mockResolvedValueOnce({ ok: true, affected: 1 })
    openBulkDelete([A, B], [1])
    fireEvent.click(await dialogBtn('Delete'))
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Deleted 1 tag'))
  })

  it('a partial delete warns with both counts (not a success)', async () => {
    actions.deleteNonConformingTagsBulk.mockResolvedValueOnce({ ok: true, affected: 1 })
    openBulkDelete([A, B], [1, 2])
    fireEvent.click(await dialogBtn('Delete'))
    await waitFor(() => expect(toast.warning).toHaveBeenCalledWith('Deleted 1 of 2 tags — 1 could not be deleted'))
    expect(toast.success).not.toHaveBeenCalled()
    expect(refresh).toHaveBeenCalledTimes(1)
    // the tags that could not be deleted stay selected (so the user can retry / see what is left)
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(screen.getByText('2 selected')).toBeInTheDocument()
  })

  it('a no-op delete (affected 0) says nothing was deleted (not a success)', async () => {
    actions.deleteNonConformingTagsBulk.mockResolvedValueOnce({ ok: true, affected: 0 })
    openBulkDelete([A, B], [1, 2])
    fireEvent.click(await dialogBtn('Delete'))
    await waitFor(() => expect(toast.info).toHaveBeenCalledWith('Nothing was deleted — the selected tags were not removed'))
    expect(toast.success).not.toHaveBeenCalled()
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(screen.getByText('2 selected')).toBeInTheDocument()
    expect(refresh).toHaveBeenCalledTimes(1)
  })

  it('a returned { error } toasts it, keeps the inline error and the selection, closes, and a retry can succeed', async () => {
    actions.deleteNonConformingTagsBulk.mockResolvedValueOnce({ error: 'bulk nope' })
    openBulkDelete([A, B], [1, 2])
    fireEvent.click(await dialogBtn('Delete'))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('bulk nope'))
    expect(await screen.findByText('bulk nope')).toBeInTheDocument()
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(refresh).not.toHaveBeenCalled()
    expect(screen.getByText('2 selected')).toBeInTheDocument()

    await clickWhenEnabled(() => screen.getByRole('button', { name: 'Delete Selected' }))
    await clickWhenEnabled(confirmBtn('Delete'))
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Deleted 2 tags'))
    expect(actions.deleteNonConformingTagsBulk).toHaveBeenCalledTimes(2)
  })

  it('a REJECTED call toasts the connection message, keeps the selection, refreshes once, closes, and a retry works', async () => {
    actions.deleteNonConformingTagsBulk.mockRejectedValueOnce(new Error('Failed to find Server Action'))
    openBulkDelete([A, B], [1, 2])
    fireEvent.click(await dialogBtn('Delete'))
    const msg = 'Bulk delete failed — check your connection and try again.'
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(msg))
    expect(await screen.findByText(msg)).toBeInTheDocument()
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(screen.getByText('2 selected')).toBeInTheDocument()

    await clickWhenEnabled(() => screen.getByRole('button', { name: 'Delete Selected' }))
    await clickWhenEnabled(confirmBtn('Delete'))
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Deleted 2 tags'))
  })

  it('a NEXT_REDIRECT rejection toasts nothing and leaks no rejection', async () => {
    const leaked = vi.fn()
    process.on('unhandledRejection', leaked)
    actions.deleteNonConformingTagsBulk.mockRejectedValueOnce(nextRedirect())
    openBulkDelete([A, B], [1, 2])
    fireEvent.click(await dialogBtn('Delete'))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    await new Promise((r) => setTimeout(r, 0))
    process.off('unhandledRejection', leaked)
    expect(actions.deleteNonConformingTagsBulk).toHaveBeenCalledTimes(1)
    expect(toast.error).not.toHaveBeenCalled()
    expect(toast.success).not.toHaveBeenCalled()
    expect(leaked).not.toHaveBeenCalled()
  })

  it('a bulk resolve keeps both bulk buttons disabled until the refreshed rows have landed, not just until the call returns', async () => {
    // done() used to fire when the transition callback returned, i.e. right after router.refresh() was issued: on a slow refresh the old
    // selection stayed on screen with enabled-looking buttons whose clicks were silently ignored (isPending still true).
    const gate = deferred<void>()
    let bump: () => void = () => {}
    refresh.mockImplementation(() => bump())
    function Slow({ p }: { p: Promise<void> }) { use(p); return null }
    function Harness() {
      const [v, setV] = useState(0)
      bump = () => setV((x) => x + 1)
      return (
        <>
          {v > 0 && <Slow p={gate.promise} />}
          <NonConformingTagsTable rows={v > 0 ? [C] : [A, B]} variant="page" canEdit showBulkActions nowMs={NOW} />
        </>
      )
    }
    actions.resolveNonConformingTagsBulk.mockResolvedValue({ ok: true, affected: 2 })
    render(<Harness />)
    selectRows(1, 2)
    fireEvent.click(screen.getByRole('button', { name: 'Resolve Selected' }))
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
    await new Promise((r) => setTimeout(r, 20)) // the call has returned; the refreshed rows have not committed
    expect(screen.getByRole('button', { name: 'Resolve Selected' })).toBeDisabled()
    expect(screen.getByRole('button', { name: 'Delete Selected' })).toBeDisabled()
    await act(async () => { gate.resolve() })
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Resolve Selected' })).toBeNull())
  })

  it('while a single-row Resolve is pending, Resolve Selected and Delete Selected look disabled (not silently ignored)', async () => {
    // Both bulk handlers return early while the page-wide isPending is true; the bar only knew its own busy flag, so the buttons looked live.
    const d = deferred<{ ok: true }>()
    actions.resolveNonConformingTag.mockReturnValue(d.promise)
    renderTable([A, B, C])
    selectRows(2, 3)
    fireEvent.click(screen.getAllByRole('button', { name: 'Resolve Uniform A' })[0])
    await waitFor(() => expect(actions.resolveNonConformingTag).toHaveBeenCalledTimes(1))
    expect(screen.getByRole('button', { name: 'Resolve Selected' })).toBeDisabled()
    expect(screen.getByRole('button', { name: 'Delete Selected' })).toBeDisabled()
    d.resolve({ ok: true })
    await waitFor(() => expect(screen.getByRole('button', { name: 'Resolve Selected' })).toBeEnabled())
  })
})
