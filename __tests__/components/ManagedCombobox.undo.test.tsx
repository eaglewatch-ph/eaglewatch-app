import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest'
import { render, screen, cleanup, fireEvent, waitFor, within, act } from '@testing-library/react'
import ManagedCombobox from '@/components/ManagedCombobox'
import { writeDone, clickToastAction } from '../helpers/managed-combobox'
import { toast } from 'sonner'

vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn(), info: vi.fn() } }))
afterEach(cleanup)
beforeEach(() => vi.clearAllMocks())

const opts = [
  { id: '1', label: 'Makati', count: 44 },
  { id: '2', label: 'Paranaque', count: 1 },
  { id: '3', label: 'Parañaque', count: 4 },
  { id: '4', label: 'Cainta', count: 0 },
]
const open = () => { fireEvent.click(screen.getByRole('button', { name: 'City' })); return screen.getByRole('combobox') }
const proxy = (c: HTMLElement) => c.querySelector('input[name="city"]') as HTMLInputElement
// The toast's Undo action, as sonner would call it.
// A person clicks Undo after the change finished: the picker ignores an Undo while a write is still running (T-35).
const clickToastUndo = async () => {
  await writeDone()
  const call = vi.mocked(toast.success).mock.calls.find(([, o]) => (o as { action?: unknown })?.action)
  expect(call).toBeTruthy()
  await act(async () => { clickToastAction(call![1]) })
}
const undoOk = (o: Partial<import('@/lib/option-lists/types').UndoOutcome> = {}) =>
  ({ ok: true as const, action: 'merge' as const, fromLabel: 'Paranaque', toLabel: 'Parañaque', optionId: '3', sourceId: '2',
     restored: 1, skipped: 0, restoredIds: {}, ...o })
const reloadOk = vi.fn().mockResolvedValue({ ok: true, options: opts })

async function mergeParanaque(extra: Record<string, unknown> = {}) {
  const onRename = vi.fn().mockResolvedValue({ ok: true, option: { id: '3', label: 'Parañaque' }, merged: true, from: 'Paranaque', affected: 1, changeId: 77 })
  const r = render(<ManagedCombobox ariaLabel="City" name="city" defaultValue="Paranaque" options={opts} canManage
    onRename={onRename} onReload={reloadOk} usageLabel="detachments" {...extra} />)
  open()
  fireEvent.click(screen.getByRole('button', { name: 'Rename Paranaque' }))
  const edit = screen.getByRole('textbox', { name: 'New name for Paranaque' })
  fireEvent.change(edit, { target: { value: 'Parañaque' } })
  fireEvent.keyDown(edit, { key: 'Enter' })
  fireEvent.click(within(await screen.findByRole('alertdialog')).getByRole('button', { name: 'Merge' }))
  await waitFor(() => expect(proxy(r.container).value).toBe('Parañaque'))
  await writeDone() // the dialog closes and the trigger re-enables together, once the write has ended
  return r
}

async function renameCainta(extra: Record<string, unknown> = {}) {
  const onRename = vi.fn().mockResolvedValue({ ok: true, option: { id: '4', label: 'Cainta, Rizal' }, merged: false, from: 'Cainta', affected: 0, changeId: null })
  render(<ManagedCombobox ariaLabel="City" options={opts} canManage onRename={onRename} {...extra} />)
  open()
  fireEvent.click(screen.getByRole('button', { name: 'Rename Cainta' }))
  const edit = screen.getByRole('textbox', { name: 'New name for Cainta' })
  fireEvent.change(edit, { target: { value: 'Cainta, Rizal' } })
  fireEvent.keyDown(edit, { key: 'Enter' })
  await waitFor(() => expect(toast.success).toHaveBeenCalled())
}

describe('ManagedCombobox undo', () => {
  it('the success toast carries Undo, which undoes by change id, reloads the options and reports', async () => {
    const onUndo = vi.fn().mockResolvedValue(undoOk())
    await mergeParanaque({ onUndo })
    expect(vi.mocked(toast.success).mock.calls[0][1]).toMatchObject({ duration: 10000, action: { label: 'Undo' } })
    await clickToastUndo()
    expect(onUndo).toHaveBeenCalledWith(77)
    await waitFor(() => expect(reloadOk).toHaveBeenCalled())
    expect(toast.success).toHaveBeenLastCalledWith('Undone — restored 1 record.')
  })

  it('no Undo action when nothing was journalled (changeId null)', async () => {
    await renameCainta({ onUndo: vi.fn() })
    expect(vi.mocked(toast.success).mock.calls[0][1]?.action).toBeUndefined()
  })

  it('no Undo action without onUndo, even when the change was journalled', async () => {
    const onRename = vi.fn().mockResolvedValue({ ok: true, option: { id: '4', label: 'Cainta, Rizal' }, merged: false, from: 'Cainta', affected: 0, changeId: 12 })
    await renameCainta({ onRename })
    expect(vi.mocked(toast.success).mock.calls[0][1]?.action).toBeUndefined()
  })

  it('undo of a merge that moved the selection puts the old value back', async () => {
    const onChange = vi.fn()
    const { container } = await mergeParanaque({ onUndo: vi.fn().mockResolvedValue(undoOk()), onChange })
    await clickToastUndo()
    await waitFor(() => expect(proxy(container).value).toBe('Paranaque'))
    expect(onChange).toHaveBeenLastCalledWith('Paranaque', expect.anything())
  })

  it('undo leaves alone a selection the user changed since', async () => {
    const { container } = await mergeParanaque({ onUndo: vi.fn().mockResolvedValue(undoOk()) })
    open(); fireEvent.click(screen.getByRole('option', { name: /Makati/ }))
    await clickToastUndo()
    await waitFor(() => expect(reloadOk).toHaveBeenCalled())
    expect(proxy(container).value).toBe('Makati')
  })

  it('id kind: undo of a merge moves the selection back to the re-created source id', async () => {
    const onRename = vi.fn().mockResolvedValue({ ok: true, option: { id: '3', label: 'Parañaque' }, merged: true, from: 'Paranaque', affected: 1, changeId: 5 })
    const { container } = render(<ManagedCombobox ariaLabel="City" name="city" valueKind="id" defaultValue="2" options={opts} canManage
      onRename={onRename} onUndo={vi.fn().mockResolvedValue(undoOk())} onReload={reloadOk} />)
    open()
    fireEvent.click(screen.getByRole('button', { name: 'Rename Paranaque' }))
    const edit = screen.getByRole('textbox', { name: 'New name for Paranaque' })
    fireEvent.change(edit, { target: { value: 'Parañaque' } })
    fireEvent.keyDown(edit, { key: 'Enter' })
    fireEvent.click(within(await screen.findByRole('alertdialog')).getByRole('button', { name: 'Merge' }))
    await waitFor(() => expect(proxy(container).value).toBe('3'))
    await clickToastUndo()
    await waitFor(() => expect(proxy(container).value).toBe('2'))
  })

  // Found by the e2e under load: the merge removed id 2 from the list, the undo re-selects it BEFORE the reload lists
  // it again, and the trigger fell back to printing the raw id (a UUID in the app) until the reload returned.
  it('id kind: while the reload after an undo is still running, the trigger shows the restored name, never the id', async () => {
    const onRename = vi.fn().mockResolvedValue({ ok: true, option: { id: '3', label: 'Parañaque' }, merged: true, from: 'Paranaque', affected: 1, changeId: 5 })
    type Reload = { ok: true; options: typeof opts }
    let finishReload: (v: Reload) => void = () => {}
    // The merge drops id 2 from the list itself (no reload); the undo's reload is the one still running.
    const slowReload = vi.fn(() => new Promise<Reload>((r) => { finishReload = r }))
    const { container } = render(<ManagedCombobox ariaLabel="City" name="city" valueKind="id" defaultValue="2" options={opts} canManage
      onRename={onRename} onUndo={vi.fn().mockResolvedValue(undoOk())} onReload={slowReload} />)
    open()
    fireEvent.click(screen.getByRole('button', { name: 'Rename Paranaque' }))
    const edit = screen.getByRole('textbox', { name: 'New name for Paranaque' })
    fireEvent.change(edit, { target: { value: 'Parañaque' } })
    fireEvent.keyDown(edit, { key: 'Enter' })
    fireEvent.click(within(await screen.findByRole('alertdialog')).getByRole('button', { name: 'Merge' }))
    await waitFor(() => expect(proxy(container).value).toBe('3'))
    await clickToastUndo()
    await waitFor(() => expect(proxy(container).value).toBe('2'))
    const trigger = screen.getByRole('button', { name: 'City' })
    expect(trigger.textContent).toContain('Paranaque')
    expect(trigger.textContent).not.toBe('2')
    await act(async () => { finishReload({ ok: true, options: opts }) })
    expect(screen.getByRole('button', { name: 'City' }).textContent).toContain('Paranaque')
  })

  it('a bound record that the undo restored follows it; one it skipped does not', async () => {
    const restored = render(<ManagedCombobox ariaLabel="City" name="city" defaultValue="Parañaque" options={opts} canManage
      boundRecord={{ table: 'detachments', id: 'd1' }} onReload={reloadOk}
      onUndo={vi.fn().mockResolvedValue(undoOk({ restoredIds: { detachments: ['d1'] } }))}
      onFetchChanges={vi.fn().mockResolvedValue({ ok: true, changes: [
        { id: 77, action: 'merge', fromLabel: 'Paranaque', toLabel: 'Parañaque', actorName: 'A', totalAffected: 1,
          createdAt: '2026-10-05T01:00:00Z', undoneAt: null, undoneByName: null, undoOf: null, blockedBy: null }] })} />)
    open(); fireEvent.click(screen.getByRole('button', { name: 'Recent changes' }))
    fireEvent.click(await screen.findByRole('button', { name: 'Undo: Merged “Paranaque” into “Parañaque”' }))
    fireEvent.click(within(await screen.findByRole('alertdialog')).getByRole('button', { name: 'Undo' }))
    await waitFor(() => expect(proxy(restored.container).value).toBe('Paranaque'))
    cleanup()
    reloadOk.mockClear()

    const skippedUndo = vi.fn().mockResolvedValue(undoOk({ restoredIds: { detachments: ['d9'] }, skipped: 1 }))
    const skipped = render(<ManagedCombobox ariaLabel="City" name="city" defaultValue="Parañaque" options={opts} canManage
      boundRecord={{ table: 'detachments', id: 'd1' }} onReload={reloadOk}
      onUndo={skippedUndo}
      onFetchChanges={vi.fn().mockResolvedValue({ ok: true, changes: [
        { id: 77, action: 'merge', fromLabel: 'Paranaque', toLabel: 'Parañaque', actorName: 'A', totalAffected: 2,
          createdAt: '2026-10-05T01:00:00Z', undoneAt: null, undoneByName: null, undoOf: null, blockedBy: null }] })} />)
    open(); fireEvent.click(screen.getByRole('button', { name: 'Recent changes' }))
    fireEvent.click(await screen.findByRole('button', { name: 'Undo: Merged “Paranaque” into “Parañaque”' }))
    fireEvent.click(within(await screen.findByRole('alertdialog')).getByRole('button', { name: 'Undo' }))
    await waitFor(() => expect(skippedUndo).toHaveBeenCalledWith(77))
    await waitFor(() => expect(reloadOk).toHaveBeenCalled())
    expect(proxy(skipped.container).value).toBe('Parañaque')
  })

  it('a bound record whose change deleted the entry (toLabel null) leaves the field alone', async () => {
    const { container } = render(<ManagedCombobox ariaLabel="City" name="city" defaultValue="" options={opts} canManage
      boundRecord={{ table: 'detachments', id: 'd1' }} onReload={reloadOk}
      onUndo={vi.fn().mockResolvedValue(undoOk({ action: 'delete', toLabel: null, fromLabel: 'Cainta', optionId: '4', sourceId: null, restoredIds: { detachments: ['d1'] } }))}
      onFetchChanges={vi.fn().mockResolvedValue({ ok: true, changes: [
        { id: 9, action: 'delete', fromLabel: 'Cainta', toLabel: null, actorName: 'A', totalAffected: 0,
          createdAt: '2026-10-05T01:00:00Z', undoneAt: null, undoneByName: null, undoOf: null, blockedBy: null }] })} />)
    open(); fireEvent.click(screen.getByRole('button', { name: 'Recent changes' }))
    fireEvent.click(await screen.findByRole('button', { name: 'Undo: Deleted “Cainta”' }))
    fireEvent.click(within(await screen.findByRole('alertdialog')).getByRole('button', { name: 'Undo' }))
    await waitFor(() => expect(reloadOk).toHaveBeenCalled())
    expect(proxy(container).value).toBe('')
  })

  it('a stale toast Undo shows the server message and changes nothing', async () => {
    const onUndo = vi.fn().mockResolvedValue({ ok: false, error: 'A newer change (#80) to this entry must be undone first.' })
    const { container } = await mergeParanaque({ onUndo })
    reloadOk.mockClear()
    await clickToastUndo()
    expect(toast.error).toHaveBeenCalledWith('A newer change (#80) to this entry must be undone first.')
    expect(proxy(container).value).toBe('Parañaque')
    expect(reloadOk).not.toHaveBeenCalled()
  })

  it('a rejected undo call toasts a short message and leaves the form usable', async () => {
    const onUndo = vi.fn().mockRejectedValue(new Error('network'))
    const { container } = await mergeParanaque({ onUndo })
    reloadOk.mockClear()
    await clickToastUndo()
    expect(toast.error).toHaveBeenCalledWith('Couldn’t undo — try again.')
    expect(proxy(container).value).toBe('Parañaque')
    expect(reloadOk).not.toHaveBeenCalled()
    open()
    expect(screen.getByRole('option', { name: /Makati/ })).toBeTruthy()
  })

  it('a second click while the undo runs sends no second request', async () => {
    let resolve!: (v: unknown) => void
    const onUndo = vi.fn().mockReturnValue(new Promise((r) => { resolve = r }))
    await mergeParanaque({ onUndo })
    await writeDone()
    const call = vi.mocked(toast.success).mock.calls.find(([, o]) => (o as { action?: unknown })?.action)!
    const click = () => clickToastAction(call[1])
    await act(async () => { click(); click() })
    expect(onUndo).toHaveBeenCalledTimes(1)
    await act(async () => { resolve(undoOk()) })
  })

  it('a failed reload keeps the form value and says the list did not refresh', async () => {
    const { container } = await mergeParanaque({ onUndo: vi.fn().mockResolvedValue(undoOk()), onReload: vi.fn().mockResolvedValue({ ok: false, error: 'x' }) })
    await clickToastUndo()
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Undone, but the list didn’t refresh — reload the page to see it.'))
    expect(proxy(container).value).toBe('Paranaque')
  })

  it('a rejected reload is treated like a failed one', async () => {
    await mergeParanaque({ onUndo: vi.fn().mockResolvedValue(undoOk()), onReload: vi.fn().mockRejectedValue(new Error('network')) })
    await clickToastUndo()
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Undone, but the list didn’t refresh — reload the page to see it.'))
    expect(toast.success).toHaveBeenLastCalledWith('Undone — restored 1 record.')
  })

  it('no Recent changes link without canManage', () => {
    render(<ManagedCombobox ariaLabel="City" options={opts} onUndo={vi.fn()} onFetchChanges={vi.fn()} />)
    open()
    expect(screen.queryByRole('button', { name: 'Recent changes' })).toBeNull()
  })

  it('no Recent changes link without onUndo or without onFetchChanges', () => {
    const { unmount } = render(<ManagedCombobox ariaLabel="City" options={opts} canManage onFetchChanges={vi.fn()} />)
    open()
    expect(screen.queryByRole('button', { name: 'Recent changes' })).toBeNull()
    unmount()
    render(<ManagedCombobox ariaLabel="City" options={opts} canManage onUndo={vi.fn()} />)
    open()
    expect(screen.queryByRole('button', { name: 'Recent changes' })).toBeNull()
  })

  it('the Recent changes dialog is titled with the plural noun', async () => {
    render(<ManagedCombobox ariaLabel="City" options={opts} canManage nounPlural="cities" onUndo={vi.fn()}
      onFetchChanges={vi.fn().mockResolvedValue({ ok: true, changes: [] })} />)
    open(); fireEvent.click(screen.getByRole('button', { name: 'Recent changes' }))
    expect(await screen.findByRole('dialog', { name: 'Recent changes to cities' })).toBeTruthy()
    expect(await screen.findByText('No changes yet.')).toBeTruthy()
  })
})

// rev 3.3 (Codex recheck P2): Recent changes must undo a change THIS tab made exactly as the toast
// would, after the toast is gone. Unbound (new-record) forms only, and the undo outcomes carry NO
// restoredIds, so rule 2 cannot be what moves the selection: only the per-tab map can.
const historyRow = (id: number, action: 'rename' | 'merge' | 'delete', fromLabel: string, toLabel: string | null) => ({
  id, action, fromLabel, toLabel, actorName: 'A', totalAffected: 0, createdAt: '2026-10-05T01:00:00Z',
  undoneAt: null, undoneByName: null, undoOf: null, blockedBy: null })
const typeNewName = (from: string, to: string) => {
  open(); fireEvent.click(screen.getByRole('button', { name: `Rename ${from}` }))
  const edit = screen.getByRole('textbox', { name: `New name for ${from}` })
  fireEvent.change(edit, { target: { value: to } })
  fireEvent.keyDown(edit, { key: 'Enter' })
}
async function undoFromHistory(description: string) {
  // Any successful rename closes the popover (T-40); toggle it only if it is still shut.
  // The trigger is disabled while the change's own write runs (T-18), and its toast fires inside that window.
  // The confirm dialog of a merge also closes only when the write ends, so look the trigger up afterwards.
  await writeDone()
  const trigger = screen.getByRole('button', { name: 'City' })
  if (trigger.getAttribute('aria-expanded') !== 'true') fireEvent.click(trigger)
  fireEvent.click(screen.getByRole('button', { name: 'Recent changes' }))
  fireEvent.click(await screen.findByRole('button', { name: `Undo: ${description}` }))
  fireEvent.click(within(await screen.findByRole('alertdialog')).getByRole('button', { name: 'Undo' }))
}
function scenario(action: 'rename' | 'merge' | 'delete') {
  if (action === 'rename') return {
    start: { label: 'Cainta', id: '4' }, moved: { label: 'Cainta, Rizal', id: '4' },   // a rename keeps the id
    desc: 'Renamed “Cainta” to “Cainta, Rizal”', row: historyRow(31, 'rename', 'Cainta', 'Cainta, Rizal'),
    props: { onRename: vi.fn().mockResolvedValue({ ok: true, option: { id: '4', label: 'Cainta, Rizal' }, merged: false, from: 'Cainta', affected: 0, changeId: 31 }) },
    outcome: undoOk({ action: 'rename', fromLabel: 'Cainta', toLabel: 'Cainta, Rizal', optionId: '4', sourceId: null, restored: 0 }),
    act: async () => { typeNewName('Cainta', 'Cainta, Rizal') },                       // unused → no confirm
  }
  if (action === 'merge') return {
    start: { label: 'Paranaque', id: '2' }, moved: { label: 'Parañaque', id: '3' },
    desc: 'Merged “Paranaque” into “Parañaque”', row: historyRow(32, 'merge', 'Paranaque', 'Parañaque'),
    props: { onRename: vi.fn().mockResolvedValue({ ok: true, option: { id: '3', label: 'Parañaque' }, merged: true, from: 'Paranaque', affected: 1, changeId: 32 }) },
    outcome: undoOk({ restored: 0 }),
    act: async () => {
      typeNewName('Paranaque', 'Parañaque')
      fireEvent.click(within(await screen.findByRole('alertdialog')).getByRole('button', { name: 'Merge' }))
    },
  }
  return {
    start: { label: 'Cainta', id: '4' }, moved: { label: '', id: '' },                   // deleting the selected entry clears it
    desc: 'Deleted “Cainta”', row: historyRow(33, 'delete', 'Cainta', null),
    props: { onDelete: vi.fn().mockResolvedValue({ ok: true, deleted: true, changeId: 33 }) },
    outcome: undoOk({ action: 'delete', fromLabel: 'Cainta', toLabel: null, optionId: '4', sourceId: null, restored: 0 }),
    act: async () => {
      open(); fireEvent.click(screen.getByRole('button', { name: 'Delete Cainta' }))
      fireEvent.click(within(await screen.findByRole('alertdialog')).getByRole('button', { name: 'Delete' }))
    },
  }
}
const renderUnbound = (kind: 'label' | 'id', s: ReturnType<typeof scenario>, onChange = vi.fn()) =>
  render(<ManagedCombobox ariaLabel="City" name="city" valueKind={kind} defaultValue={s.start[kind]} options={opts} canManage
    onChange={onChange} onReload={reloadOk} usageLabel="detachments"
    onUndo={vi.fn().mockResolvedValue(s.outcome)} onFetchChanges={vi.fn().mockResolvedValue({ ok: true, changes: [s.row] })} {...s.props} />)

describe('history undo in an unsaved form (rev 3.3)', () => {
  it.each([
    ['label', 'rename'], ['label', 'merge'], ['label', 'delete'],
    ['id', 'rename'], ['id', 'merge'], ['id', 'delete'],
  ] as const)('%s kind: undoing this tab’s %s from Recent changes restores the selection, as the toast would', async (kind, action) => {
    const s = scenario(action)
    const onChange = vi.fn()
    const { container } = renderUnbound(kind, s, onChange)
    await s.act()
    await waitFor(() => expect(proxy(container).value).toBe(s.moved[kind]))
    await undoFromHistory(s.desc)                       // the toast is never clicked: as if it had expired
    await waitFor(() => expect(proxy(container).value).toBe(s.start[kind]))
    // The history dialog stays open (so several changes can be undone in a row), which hides the trigger from the a11y tree.
    await waitFor(() => expect(screen.getByRole('button', { name: 'City', hidden: true }).textContent).toContain(s.start.label))
    if (s.moved[kind] !== s.start[kind]) expect(onChange).toHaveBeenLastCalledWith(s.start[kind], expect.anything())
  })

  it.each(['label', 'id'] as const)('%s kind: history undo leaves alone a selection the user changed since', async (kind) => {
    const s = scenario('merge')
    const { container } = renderUnbound(kind, s)
    await s.act()
    await waitFor(() => expect(proxy(container).value).toBe(s.moved[kind]))
    await writeDone() // the merge dialog closes with the write
    open(); fireEvent.click(screen.getByRole('option', { name: /Makati/ }))
    await undoFromHistory(s.desc)
    await waitFor(() => expect(reloadOk).toHaveBeenCalled())
    expect(proxy(container).value).toBe(kind === 'label' ? 'Makati' : '1')
  })
})

describe('Recent changes refreshes after a toast Undo (T-38)', () => {
  it('a toast Undo clicked while the dialog is open re-reads the dialog’s rows', async () => {
    const row = (undone: boolean) => ({ ...historyRow(77, 'merge', 'Paranaque', 'Parañaque'),
      undoneAt: undone ? '2026-10-05T02:00:00Z' : null, undoneByName: undone ? 'Admin' : null })
    const onFetchChanges = vi.fn()
      .mockResolvedValueOnce({ ok: true, changes: [row(false)] })
      .mockResolvedValue({ ok: true, changes: [row(true)] })
    await mergeParanaque({ onUndo: vi.fn().mockResolvedValue(undoOk()), onFetchChanges })
    await writeDone()
    open(); fireEvent.click(screen.getByRole('button', { name: 'Recent changes' }))
    expect(await screen.findByRole('button', { name: 'Undo: Merged “Paranaque” into “Parañaque”' })).toBeTruthy()
    await clickToastUndo()
    await waitFor(() => expect(onFetchChanges).toHaveBeenCalledTimes(2))
    expect(await screen.findByText(/Undone by Admin/)).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'Undo: Merged “Paranaque” into “Parañaque”' })).toBeNull()
  })
})

describe('T-38 with the Recent changes dialog CLOSED', () => {
  it('a toast Undo does not fetch the history; opening the dialog afterwards reads it fresh', async () => {
    const row = (undone: boolean) => ({ ...historyRow(77, 'merge', 'Paranaque', 'Parañaque'),
      undoneAt: undone ? '2026-10-05T02:00:00Z' : null, undoneByName: undone ? 'Admin' : null })
    const onFetchChanges = vi.fn().mockResolvedValue({ ok: true, changes: [row(true)] })
    const onUndo = vi.fn().mockResolvedValue(undoOk())
    await mergeParanaque({ onUndo, onFetchChanges })
    await clickToastUndo()
    await waitFor(() => expect(onUndo).toHaveBeenCalledWith(77))
    await writeDone()
    expect(onFetchChanges).not.toHaveBeenCalled() // nothing is showing the history, so nothing re-reads it
    open(); fireEvent.click(screen.getByRole('button', { name: 'Recent changes' }))
    expect(await screen.findByText(/Undone by Admin/)).toBeTruthy()
    expect(onFetchChanges).toHaveBeenCalledTimes(1)
  })
})

// Task 8c2 (T-37): the undo paths PR 1 left untested.
describe('undo edge cases (T-37)', () => {
  const changes = (undone: boolean) => [{ ...historyRow(77, 'merge', 'Paranaque', 'Parañaque'),
    undoneAt: undone ? '2026-10-05T02:00:00Z' : null, undoneByName: undone ? 'Admin' : null }]
  const desc = 'Merged “Paranaque” into “Parañaque”'
  const toastUndoClick = () => {
    const call = vi.mocked(toast.success).mock.calls.find(([, o]) => (o as { action?: unknown })?.action)!
    return () => clickToastAction(call[1])
  }

  it('undo while busy: a running toast Undo holds the Recent changes dialog’s Undo buttons', async () => {
    let resolve!: (v: unknown) => void
    const onUndo = vi.fn().mockReturnValue(new Promise((r) => { resolve = r }))
    const onFetchChanges = vi.fn().mockResolvedValue({ ok: true, changes: changes(false) })
    await mergeParanaque({ onUndo, onFetchChanges })
    const clickToast = toastUndoClick()
    open(); fireEvent.click(screen.getByRole('button', { name: 'Recent changes' }))
    const undoBtn = await screen.findByRole('button', { name: `Undo: ${desc}` }) as HTMLButtonElement
    expect(undoBtn.disabled).toBe(false)
    await act(async () => { clickToast() })
    await waitFor(() => expect(undoBtn.disabled).toBe(true)) // the dialog cannot start a second undo meanwhile
    fireEvent.click(undoBtn)
    expect(screen.queryByRole('alertdialog')).toBeNull() // and its confirm does not even open
    expect(onUndo).toHaveBeenCalledTimes(1)
    await act(async () => { resolve(undoOk()) })
    await waitFor(() => expect(toast.success).toHaveBeenLastCalledWith('Undone — restored 1 record.'))
  })

  it('unmounting mid-undo: no throw, no reload, no selection change after the picker is gone', async () => {
    let resolve!: (v: unknown) => void
    const onUndo = vi.fn().mockReturnValue(new Promise((r) => { resolve = r }))
    const onChange = vi.fn()
    const onReload = vi.fn().mockResolvedValue({ ok: true, options: opts })
    const unhandled = vi.fn()
    const onUnhandled = (e: unknown) => unhandled(e)
    process.on('unhandledRejection', onUnhandled)
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      const { unmount } = await mergeParanaque({ onUndo, onChange, onReload })
      onChange.mockClear()
      reloadOk.mockClear()
      await writeDone()
      const clickToast = toastUndoClick()
      await act(async () => { clickToast() })
      expect(onUndo).toHaveBeenCalledTimes(1)
      unmount()
      await act(async () => { resolve(undoOk()) })
      await new Promise((r) => setTimeout(r, 30))
      expect(onChange).not.toHaveBeenCalled() // restoreSelection is skipped
      expect(onReload).not.toHaveBeenCalled()
      expect(errors).not.toHaveBeenCalled() // no setState-after-unmount / act warning
      expect(unhandled).not.toHaveBeenCalled()
    } finally {
      process.off('unhandledRejection', onUnhandled)
      errors.mockRestore()
    }
  })

  it('rule 1 does not fall through to rule 2: a selection the user moved stays, even though the bound record was restored', async () => {
    const { container } = await mergeParanaque({
      boundRecord: { table: 'detachments', id: 'd1' },
      // The outcome names 'Makati' as the result, so on rule 2 alone a field showing 'Makati' WOULD follow the bound record.
      onUndo: vi.fn().mockResolvedValue(undoOk({ toLabel: 'Makati', restoredIds: { detachments: ['d1'] } })),
    })
    open(); fireEvent.click(screen.getByRole('option', { name: /Makati/ })) // the user moves on after the merge
    reloadOk.mockClear()
    await clickToastUndo()
    await waitFor(() => expect(reloadOk).toHaveBeenCalled())
    expect(proxy(container).value).toBe('Makati') // rule 1 (this tab moved it, the user moved on) decides alone
  })

  describe('a failed undo from Recent changes tells the user why, not only that the confirm closed', () => {
    const fromHistory = async (onUndo: ReturnType<typeof vi.fn>) => {
      const onFetchChanges = vi.fn().mockResolvedValue({ ok: true, changes: changes(false) })
      const r = await mergeParanaque({ onUndo, onFetchChanges })
      reloadOk.mockClear()
      vi.mocked(toast.error).mockClear()
      open(); fireEvent.click(screen.getByRole('button', { name: 'Recent changes' }))
      fireEvent.click(await screen.findByRole('button', { name: `Undo: ${desc}` }))
      fireEvent.click(within(await screen.findByRole('alertdialog')).getByRole('button', { name: 'Undo' }))
      return r
    }

    it('a refusal from the server shows its message', async () => {
      const { container } = await fromHistory(vi.fn().mockResolvedValue({ ok: false, error: 'A newer change (#80) to this entry must be undone first.' }))
      await waitFor(() => expect(toast.error).toHaveBeenCalledWith('A newer change (#80) to this entry must be undone first.'))
      await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
      expect(proxy(container).value).toBe('Parañaque')
      expect(reloadOk).not.toHaveBeenCalled()
    })

    it('a rejected call shows the short retry message', async () => {
      await fromHistory(vi.fn().mockRejectedValue(new Error('network')))
      await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Couldn’t undo — try again.'))
      await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    })
  })
})
