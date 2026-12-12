import { describe, it, expect, vi, afterEach, type Mock } from 'vitest'
import { render, screen, cleanup, fireEvent, waitFor, within } from '@testing-library/react'
import { RecentChangesDialog } from '@/components/managed-combobox/RecentChangesDialog'
import type { ChangeRow } from '@/lib/option-lists/types'

afterEach(cleanup)

const row = (o: Partial<ChangeRow> = {}): ChangeRow => ({
  id: 31, action: 'merge', fromLabel: 'Paranaque', toLabel: 'Parañaque', actorName: 'Test Admin', totalAffected: 3,
  createdAt: '2026-10-05T01:00:00Z', undoneAt: null, undoneByName: null, undoOf: null, blockedBy: null, ...o,
})
const ok = (changes: ChangeRow[]) => vi.fn().mockResolvedValue({ ok: true, changes })

function show(fetchChanges: Mock<() => Promise<unknown>>, undo = vi.fn().mockResolvedValue(true)) {
  const onOpenChange = vi.fn()
  render(<RecentChangesDialog open onOpenChange={onOpenChange} title="Recent changes to cities" fetchChanges={fetchChanges as never} undo={undo} />)
  return { undo, onOpenChange }
}

describe('RecentChangesDialog', () => {
  it('shows Loading… then the rows, with the title', async () => {
    show(ok([row()]))
    expect(screen.getByText('Recent changes to cities')).toBeTruthy()
    expect(screen.getByText('Loading…')).toBeTruthy()
    expect(await screen.findByText('Merged “Paranaque” into “Parañaque”')).toBeTruthy()
    expect(screen.queryByText('Loading…')).toBeNull()
  })

  it('an unblocked row confirms before undoing, then refetches', async () => {
    const fetchChanges = ok([row()])
    const { undo } = show(fetchChanges)
    fireEvent.click(await screen.findByRole('button', { name: 'Undo: Merged “Paranaque” into “Parañaque”' }))
    const confirm = await screen.findByRole('alertdialog')
    expect(within(confirm).getByText('Undo this change?')).toBeTruthy()
    expect(within(confirm).getByText('Merged “Paranaque” into “Parañaque”. Records edited since will be left as they are.')).toBeTruthy()
    expect(undo).not.toHaveBeenCalled()
    expect(fetchChanges).toHaveBeenCalledTimes(1)
    fireEvent.click(within(confirm).getByRole('button', { name: 'Undo' }))
    await waitFor(() => expect(undo).toHaveBeenCalledWith(31))
    await waitFor(() => expect(fetchChanges).toHaveBeenCalledTimes(2))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
  })

  it('cancelling the confirm does not undo', async () => {
    const { undo } = show(ok([row()]))
    fireEvent.click(await screen.findByRole('button', { name: /^Undo: / }))
    fireEvent.click(within(await screen.findByRole('alertdialog')).getByRole('button', { name: 'Cancel' }))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(undo).not.toHaveBeenCalled()
  })

  it('an undone row is muted, has no button and says who undid it', async () => {
    show(ok([row({ undoneAt: '2026-10-05T02:00:00Z', undoneByName: 'Test Admin' })]))
    const text = await screen.findByText(/Undone by Test Admin/)
    expect(text.textContent).toContain('10:00')
    expect(screen.queryByRole('button', { name: /^Undo: / })).toBeNull()
    expect(text.closest('li')?.className).toContain('opacity-60')
  })

  it('an undo row reads Undid change #12 with no button', async () => {
    show(ok([row({ id: 40, action: 'undo', undoOf: 12, fromLabel: 'x', toLabel: null })]))
    expect(await screen.findByText('Undid change #12')).toBeTruthy()
    expect(screen.queryByRole('button', { name: /^Undo: / })).toBeNull()
  })

  it('a blocked row names the newer change and has no button', async () => {
    show(ok([row({ blockedBy: 80 })]))
    expect(await screen.findByText('Undo the newer change (#80) first')).toBeTruthy()
    expect(screen.queryByRole('button', { name: /^Undo: / })).toBeNull()
  })

  it('shows the time in Manila, the actor, the id and the record count', async () => {
    show(ok([row({ totalAffected: 1 }), row({ id: 32, actorName: null, totalAffected: 5, fromLabel: 'A', toLabel: 'B', action: 'rename' })]))
    const first = await screen.findByText(/#31/)
    expect(first.textContent).toContain('9:00')
    expect(first.textContent).toContain('Test Admin')
    expect(screen.getByText('1 record')).toBeTruthy()
    expect(screen.getByText(/#32 · System/)).toBeTruthy()
    expect(screen.getByText('5 records')).toBeTruthy()
  })

  it('a fetch failure shows the error and Try again refetches', async () => {
    const fetchChanges = vi.fn()
      .mockResolvedValueOnce({ ok: false, error: 'Could not load changes.' })
      .mockResolvedValueOnce({ ok: true, changes: [row()] })
    show(fetchChanges)
    expect(await screen.findByText('Could not load changes.')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }))
    expect(await screen.findByText('Merged “Paranaque” into “Parañaque”')).toBeTruthy()
    expect(fetchChanges).toHaveBeenCalledTimes(2)
  })

  it('announces Loading… as a status and a failure as an alert', async () => {
    show(vi.fn().mockResolvedValue({ ok: false, error: 'Could not load changes.' }))
    expect(screen.getByRole('status').textContent).toBe('Loading…')
    expect((await screen.findByRole('alert')).textContent).toBe('Could not load changes.')
  })

  it('a rejected fetch is treated as a failure', async () => {
    show(vi.fn().mockRejectedValue(new Error('network')))
    expect(await screen.findByText('Couldn’t load the changes — try again.')).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Try again' })).toBeTruthy()
  })

  it('an empty list says so', async () => {
    show(ok([]))
    expect(await screen.findByText('No changes yet.')).toBeTruthy()
  })

  it('a failed undo keeps the confirm closed and does not refetch-crash', async () => {
    const fetchChanges = ok([row()])
    const { undo } = show(fetchChanges, vi.fn().mockResolvedValue(false))
    fireEvent.click(await screen.findByRole('button', { name: /^Undo: / }))
    fireEvent.click(within(await screen.findByRole('alertdialog')).getByRole('button', { name: 'Undo' }))
    await waitFor(() => expect(undo).toHaveBeenCalledWith(31))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
  })
})

describe('RecentChangesDialog description (rev2-E)', () => {
  it('shows the host description instead of the default when given', async () => {
    render(<RecentChangesDialog open onOpenChange={vi.fn()} title="Recent changes to labels" description="Merges are kept here and can be undone, newest first. Plain renames and deletes are not recorded."
      fetchChanges={ok([]) as never} undo={vi.fn()} />)
    expect(await screen.findByText('Merges are kept here and can be undone, newest first. Plain renames and deletes are not recorded.')).toBeTruthy()
    expect(screen.queryByText(/Every rename, merge and delete is kept here/)).toBeNull()
  })
  it('keeps the default text without the prop', async () => {
    show(ok([]))
    expect(await screen.findByText('Every rename, merge and delete is kept here. Undo the newest change first.')).toBeTruthy()
  })
})
