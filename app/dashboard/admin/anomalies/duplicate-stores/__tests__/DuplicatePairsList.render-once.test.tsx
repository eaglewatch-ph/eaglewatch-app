import { describe, expect, it, vi, beforeEach } from 'vitest'
import { render, screen, fireEvent, waitFor, within } from '@testing-library/react'

// dismiss/undismiss do not revalidatePath: the list is the repaint owner.
// success x1, returned failure x0, rejection x0 (nothing known to have committed).
const { dismiss, undismiss, safeRefresh } = vi.hoisted(() => ({
  dismiss: vi.fn(),
  undismiss: vi.fn(),
  safeRefresh: vi.fn(),
}))

// h34: the repaint is useSafeRefresh's (probe first), never a bare router.refresh().
vi.mock('@/lib/ui/safe-refresh', () => ({ useSafeRefresh: () => safeRefresh, noteServerReached: vi.fn(() => false) }))
vi.mock('../actions', () => ({ dismissDuplicatePair: dismiss, undismissDuplicatePair: undismiss }))
vi.mock('@/components/dashboard/anomalies/AnomalyListPage', () => ({
  AnomalyListPage: ({ items, renderRowAction, banner }: { items: Array<{ id: string }>; renderRowAction?: (i: { id: string }) => React.ReactNode; banner?: React.ReactNode }) => (
    <div>
      {banner}
      {items.map((i) => <div key={i.id}>{renderRowAction?.(i)}</div>)}
    </div>
  ),
}))

import DuplicatePairsList from '../DuplicatePairsList'
import type { PairRow, DismissedRow } from '../pair-text'

const row: PairRow = {
  id: 'a|b', aId: 'a', bId: 'b', aName: 'PS Alpha Mall', bName: 'PS Alpha',
  name: 'PS Alpha Mall ↔ PS Alpha', href: '/dashboard/admin/clients/detachments/a',
  bHref: '/dashboard/admin/clients/detachments/b', subText: 'x',
}
const row2: PairRow = {
  id: 'e|f', aId: 'e', bId: 'f', aName: 'PS Delta Mall', bName: 'PS Delta',
  name: 'PS Delta Mall ↔ PS Delta', href: '/dashboard/admin/clients/detachments/e',
  bHref: '/dashboard/admin/clients/detachments/f', subText: 'z',
}
const dismissedRow: DismissedRow = {
  id: 'c|d', aId: 'c', bId: 'd', aName: 'PS Gamma Mall', bName: 'PS Gamma',
  name: 'PS Gamma Mall ↔ PS Gamma', href: '/dashboard/admin/clients/detachments/c',
  bHref: '/dashboard/admin/clients/detachments/d', subText: 'y',
  dismissedBy: 'Ian', dismissedOn: 'Oct 8, 2026', dismissedAt: '2026-10-08T01:00:00+00:00', note: 'Two real shops',
}

function renderList(canDismiss = true) {
  return render(
    <DuplicatePairsList title="t" subtitle="s" rows={[row]} dismissed={[dismissedRow]}
      filename="f.csv" page={1} perPage={25} canDismiss={canDismiss} />,
  )
}

beforeEach(() => { vi.clearAllMocks() })

describe('DuplicatePairsList — one render per click', () => {
  it('Not a duplicate -> Save: dismiss once with a null note, refresh x1, status shown', async () => {
    dismiss.mockResolvedValue({ ok: true })
    renderList()
    fireEvent.click(screen.getByRole('button', { name: 'Not a duplicate' }))
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(safeRefresh).toHaveBeenCalledTimes(1))
    expect(dismiss).toHaveBeenCalledTimes(1)
    expect(dismiss).toHaveBeenCalledWith({ aId: 'a', bId: 'b', expectedNames: { a: 'PS Alpha Mall', b: 'PS Alpha' }, note: null })
    expect(screen.getByRole('status').textContent).toBe('Marked "Not a duplicate".')
  })

  it('opening the form moves focus to the note field', () => {
    renderList()
    fireEvent.click(screen.getByRole('button', { name: 'Not a duplicate' }))
    expect(document.activeElement).toBe(screen.getByLabelText('Note (optional)'))
  })

  it('sends the trimmed note', async () => {
    dismiss.mockResolvedValue({ ok: true })
    renderList()
    fireEvent.click(screen.getByRole('button', { name: 'Not a duplicate' }))
    fireEvent.change(screen.getByLabelText('Note (optional)'), { target: { value: '  two shops  ' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(dismiss).toHaveBeenCalledWith({ aId: 'a', bId: 'b', expectedNames: { a: 'PS Alpha Mall', b: 'PS Alpha' }, note: 'two shops' }))
  })

  it('alreadyDismissed counts as success (refresh x1, other-admin message)', async () => {
    dismiss.mockResolvedValue({ ok: true, alreadyDismissed: true })
    renderList()
    fireEvent.click(screen.getByRole('button', { name: 'Not a duplicate' }))
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(safeRefresh).toHaveBeenCalledTimes(1))
    expect(screen.getByRole('status').textContent).toBe('Already marked by another admin.')
  })

  it('Cancel closes the form without calling the action', () => {
    renderList()
    fireEvent.click(screen.getByRole('button', { name: 'Not a duplicate' }))
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    expect(screen.queryByLabelText('Note (optional)')).toBeNull()
    expect(dismiss).not.toHaveBeenCalled()
  })

  it('a double click on Save sends one request', async () => {
    let release!: (v: unknown) => void
    dismiss.mockReturnValue(new Promise((r) => { release = r }))
    renderList()
    fireEvent.click(screen.getByRole('button', { name: 'Not a duplicate' }))
    const save = screen.getByRole('button', { name: 'Save' })
    fireEvent.click(save)
    fireEvent.click(save)
    expect(dismiss).toHaveBeenCalledTimes(1)
    expect((save as HTMLButtonElement).disabled).toBe(true)
    release({ ok: true })
    await waitFor(() => expect(safeRefresh).toHaveBeenCalledTimes(1))
  })

  it('Undo on the dismissed row: undismiss once, refresh x1', async () => {
    undismiss.mockResolvedValue({ ok: true })
    renderList()
    const item = screen.getByRole('listitem')
    expect(within(item).getByText(/Dismissed by Ian on Oct 8, 2026/)).toBeTruthy()
    expect(within(item).getByText(/Two real shops/)).toBeTruthy()
    fireEvent.click(within(item).getByRole('button', { name: 'Undo' }))
    await waitFor(() => expect(safeRefresh).toHaveBeenCalledTimes(1))
    expect(undismiss).toHaveBeenCalledTimes(1)
    expect(undismiss).toHaveBeenCalledWith({ aId: 'c', bId: 'd', expectedNames: { a: 'PS Gamma Mall', b: 'PS Gamma' }, expectedDismissedAt: '2026-10-08T01:00:00+00:00' })
  })

  it('a double click on Undo sends one request and disables Undo while pending', async () => {
    let release!: (v: unknown) => void
    undismiss.mockReturnValue(new Promise((res) => { release = res }))
    renderList()
    const undo = screen.getByRole('button', { name: 'Undo' }) as HTMLButtonElement
    fireEvent.click(undo)
    fireEvent.click(undo)
    expect(undismiss).toHaveBeenCalledTimes(1)
    expect(undo.disabled).toBe(true)
    release({ ok: true })
    await waitFor(() => expect(safeRefresh).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(undo.disabled).toBe(false))
  })

  it('while one row is pending, the other rows\' Not a duplicate and Undo are disabled', async () => {
    let release!: (v: unknown) => void
    dismiss.mockReturnValue(new Promise((res) => { release = res }))
    render(
      <DuplicatePairsList title="t" subtitle="s" rows={[row, row2]} dismissed={[dismissedRow]}
        filename="f.csv" page={1} perPage={25} canDismiss />,
    )
    const [first, second] = screen.getAllByRole('button', { name: 'Not a duplicate' }) as HTMLButtonElement[]
    fireEvent.click(first)
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    expect(second.disabled).toBe(true)
    expect((screen.getByRole('button', { name: 'Undo' }) as HTMLButtonElement).disabled).toBe(true)
    release({ ok: true })
    await waitFor(() => expect(safeRefresh).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(second.disabled).toBe(false))
    expect((screen.getByRole('button', { name: 'Undo' }) as HTMLButtonElement).disabled).toBe(false)
  })

  it('alreadyUndone counts as success: refresh x1 and the other-admin message', async () => {
    undismiss.mockResolvedValue({ ok: true, alreadyUndone: true })
    renderList()
    fireEvent.click(screen.getByRole('button', { name: 'Undo' }))
    await waitFor(() => expect(safeRefresh).toHaveBeenCalledTimes(1))
    expect(undismiss).toHaveBeenCalledTimes(1)
    expect(screen.getByRole('status').textContent).toBe('Already moved back by another admin.')
  })

  it('returned { ok:false }: error text in role=status, refresh x0', async () => {
    undismiss.mockResolvedValue({ ok: false, error: 'Could not undo. Please try again.' })
    renderList()
    fireEvent.click(screen.getByRole('button', { name: 'Undo' }))
    await waitFor(() => expect(screen.getByRole('status').textContent).toBe('Could not undo. Please try again.'))
    expect(safeRefresh).not.toHaveBeenCalled()
  })

  it('rejected promise: reload message, refresh x0, no unhandled rejection', async () => {
    dismiss.mockRejectedValue(new Error('socket hang up'))
    renderList()
    fireEvent.click(screen.getByRole('button', { name: 'Not a duplicate' }))
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(screen.getByRole('status').textContent).toBe('Something went wrong — reload the page.'))
    expect(safeRefresh).not.toHaveBeenCalled()
  })

  it('canDismiss=false: no Not a duplicate / Undo buttons, links remain', () => {
    renderList(false)
    expect(screen.queryByRole('button', { name: 'Not a duplicate' })).toBeNull()
    expect(screen.queryByRole('button', { name: 'Undo' })).toBeNull()
    expect(screen.getAllByRole('link', { name: 'Open B' }).length).toBe(2)
  })
})
