import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, fireEvent, waitFor, cleanup } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { toast } from '@/__tests__/helpers/sonner-mock'
import { resetSafeRefresh, settleProbes, stubPing } from '@/__tests__/helpers/safe-refresh'
import { OFFLINE_TOAST_TEXT } from '@/lib/ui/safe-refresh'
import NonConformingTagsTable, { type TagRow } from '../NonConformingTagsTable'
import { dialogBtn } from '@/__tests__/helpers/confirm-dialog'

vi.mock('sonner', async () => (await import('@/__tests__/helpers/sonner-mock')).sonnerMock)

// One render per click: the resolve/reopen/delete (single + bulk) actions no
// longer revalidatePath, so this table's router.refresh() is the ONLY repaint.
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

const row = (id: string, resolved: boolean): TagRow => ({
  id, employee_id: 'emp-1', label_text: 'Uniform violation', tag_date: '2026-05-01', target_date: '2026-05-03',
  resolved_at: resolved ? '2026-05-02T00:00:00Z' : null, tagged_by_name: 'Admin', blocks_assignment_orders: false,
})
const NOW = Date.parse('2026-05-04T10:00:00Z')
const renderTable = (rows: TagRow[]) =>
  render(<NonConformingTagsTable rows={rows} variant="page" canEdit showBulkActions nowMs={NOW} />)

// The table renders each row once per layout (phone card + table row); the first match is the card's.
// Resolve / Reopen are the row's main action; Delete lives in its "Action ···" menu and confirms in a dialog.
const first = (name: string) => screen.getAllByRole('button', { name: `${name} Uniform violation` })[0]
const tickFirst = () => fireEvent.click(screen.getAllByRole('checkbox', { name: 'Select Uniform violation' })[0])
const act = async (label: string) => {
  if (label !== 'Delete') { fireEvent.click(first(label)); return }
  await userEvent.setup().click(screen.getAllByRole('button', { name: 'Action ··· for Uniform violation' })[0])
  await userEvent.setup().click(await screen.findByRole('menuitem', { name: 'Delete' }))
  fireEvent.click(await dialogBtn('Delete'))
}

// Delete Selected confirms in an in-app dialog first; Resolve / Reopen run straight away.
const confirmIfDelete = async (label: string) => {
  if (label === 'Delete Selected') fireEvent.click(await dialogBtn('Delete'))
}

describe('NonConformingTagsTable — router.refresh is the only repaint', () => {
  // A leftover native confirm() would be caught by this: nothing in the table may call it any more.
  let ping: ReturnType<typeof stubPing>
  beforeEach(() => { vi.clearAllMocks(); window.confirm = vi.fn(() => false); ping = stubPing() })
  afterEach(() => { cleanup(); resetSafeRefresh(); vi.unstubAllGlobals() })

  it.each([
    ['Resolve', 'resolveNonConformingTag', false],
    ['Reopen', 'reopenNonConformingTag', true],
    ['Delete', 'deleteNonConformingTag', false],
  ] as const)('%s: refreshes once on ok, never on error', async (label, action, resolved) => {
    const a = actions[action]
    a.mockResolvedValueOnce({ ok: true })
    const { unmount } = renderTable([row('t1', resolved)])
    await act(label)
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
    expect(a).toHaveBeenCalledWith('t1')
    unmount()

    refresh.mockClear()
    a.mockResolvedValueOnce({ error: 'nope' })
    renderTable([row('t1', resolved)])
    await act(label)
    await screen.findByText('nope')
    expect(refresh).not.toHaveBeenCalled()
  })

  it.each([
    ['Resolve Selected', 'resolveNonConformingTagsBulk'],
    ['Delete Selected', 'deleteNonConformingTagsBulk'],
  ] as const)('%s: refreshes once on ok (selection cleared), never on error', async (label, action) => {
    const a = actions[action]
    a.mockResolvedValueOnce({ ok: true, affected: 1 })
    const { unmount } = renderTable([row('t1', false)])
    tickFirst()
    fireEvent.click(screen.getByRole('button', { name: label }))
    await confirmIfDelete(label)
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
    expect(a).toHaveBeenCalledWith(['t1'])
    await waitFor(() => expect(screen.queryByRole('button', { name: label })).toBeNull())
    unmount()

    refresh.mockClear()
    a.mockResolvedValueOnce({ error: 'bulk nope' })
    renderTable([row('t1', false)])
    tickFirst()
    fireEvent.click(screen.getByRole('button', { name: label }))
    await confirmIfDelete(label)
    await screen.findByText('bulk nope')
    expect(refresh).not.toHaveBeenCalled()
  })

  it.each([
    ['Resolve', 'resolveNonConformingTag', false],
    ['Reopen', 'reopenNonConformingTag', true],
    ['Delete', 'deleteNonConformingTag', false],
  ] as const)('%s: a REJECTED call shows a short message and refreshes once (the write may have landed)', async (label, action, resolved) => {
    actions[action].mockRejectedValueOnce(new Error('Failed to find Server Action'))
    renderTable([row('t1', resolved)])
    await act(label)
    expect(await screen.findByText(`${label} failed — check your connection and try again.`)).toBeInTheDocument()
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
  })

  it('a REJECTED call with the server unreachable: no refresh, the connection toast shows, the short message stays', async () => {
    ping.setReachable(false)
    actions.resolveNonConformingTag.mockRejectedValueOnce(new Error('Failed to find Server Action'))
    renderTable([row('t1', false)])
    fireEvent.click(first('Resolve'))
    expect(await screen.findByText('Resolve failed — check your connection and try again.')).toBeInTheDocument()
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(OFFLINE_TOAST_TEXT, expect.anything()))
    await settleProbes()
    expect(refresh).not.toHaveBeenCalled()
    expect(screen.getByText('Resolve failed — check your connection and try again.')).toBeInTheDocument()
  })

  it('a returned error after an unreachable rejection still runs the refresh the rejected call left owed', async () => {
    ping.setReachable(false)
    actions.resolveNonConformingTag.mockRejectedValueOnce(new Error('Failed to find Server Action'))
    renderTable([row('t1', false)])
    fireEvent.click(first('Resolve'))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(OFFLINE_TOAST_TEXT, expect.anything()))
    await settleProbes()
    expect(refresh).not.toHaveBeenCalled()
    ping.setReachable(true)
    actions.resolveNonConformingTag.mockResolvedValueOnce({ error: 'nope' })
    await waitFor(() => expect(first('Resolve')).toBeEnabled())
    fireEvent.click(first('Resolve'))
    expect(await screen.findByText('nope')).toBeInTheDocument()
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
  })

  // The bulk bar exists only while a selection does: clearing the selection BEFORE the probe would unmount the bar (and the toast's Retry
  // context with it) the moment the server cannot be reached. The submitted tags leave the selection only when the refresh is issued.
  it('Resolve Selected with the server unreachable keeps the bar and the selection (nothing refreshed, nothing cleared); once reachable it refreshes and clears', async () => {
    ping.setReachable(false)
    actions.resolveNonConformingTagsBulk.mockResolvedValueOnce({ ok: true, affected: 1 })
    renderTable([row('t1', false)])
    tickFirst()
    fireEvent.click(screen.getByRole('button', { name: 'Resolve Selected' }))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(OFFLINE_TOAST_TEXT, expect.anything()))
    await settleProbes()
    expect(refresh).not.toHaveBeenCalled()
    expect(screen.getByRole('button', { name: 'Resolve Selected' })).toBeInTheDocument()
    ping.setReachable(true)
    window.dispatchEvent(new Event('online')) // the armed retry
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Resolve Selected' })).toBeNull())
  })

  // Another action's refresh cancels the armed retry of a bulk delete whose probe failed, so the bulk call's onRefreshed never runs: the deleted tag must
  // still leave the selection once fresh rows arrive, never stay selectable (and countable in the bar) for a second submit.
  it('Delete Selected with the server unreachable, then ANOTHER row refreshes: the deleted tag leaves the selection when fresh rows arrive', async () => {
    ping.setReachable(false)
    actions.deleteNonConformingTagsBulk.mockResolvedValueOnce({ ok: true, affected: 1 })
    const { rerender } = renderTable([row('t1', true), row('t2', false)])
    tickFirst()
    fireEvent.click(screen.getByRole('button', { name: 'Delete Selected' }))
    await confirmIfDelete('Delete Selected')
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(OFFLINE_TOAST_TEXT, expect.anything()))
    await settleProbes()
    expect(refresh).not.toHaveBeenCalled()
    expect(screen.getByRole('button', { name: 'Delete Selected' })).toBeInTheDocument()
    ping.setReachable(true)
    actions.resolveNonConformingTag.mockResolvedValueOnce({ ok: true })
    fireEvent.click(first('Resolve')) // t2: its own refresh supersedes the bulk retry
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
    rerender(<NonConformingTagsTable rows={[row('t2', true)]} variant="page" canEdit showBulkActions nowMs={NOW} />) // fresh props: t1 is gone
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Delete Selected' })).toBeNull())
  })

  it.each([
    ['Resolve Selected', 'resolveNonConformingTagsBulk', 'Bulk resolve'],
    ['Delete Selected', 'deleteNonConformingTagsBulk', 'Bulk delete'],
  ] as const)('%s: a REJECTED call shows a short message, keeps the selection and refreshes once', async (label, action, verb) => {
    actions[action].mockRejectedValueOnce(new Error('Failed to find Server Action'))
    renderTable([row('t1', false)])
    tickFirst()
    fireEvent.click(screen.getByRole('button', { name: label }))
    await confirmIfDelete(label)
    expect(await screen.findByText(`${verb} failed — check your connection and try again.`)).toBeInTheDocument()
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
    // Cannot tell what landed, so the selection (and its bulk bar) stays for a retry.
    expect(screen.getByRole('button', { name: label })).toBeInTheDocument()
  })
})
