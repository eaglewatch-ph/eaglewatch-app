import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest'
import { render, screen, cleanup, fireEvent, waitFor, within, act } from '@testing-library/react'
import { toast } from 'sonner'
import ManagedCombobox from '@/components/ManagedCombobox'
import { bySortOrderThenLabel } from '@/components/managed-combobox/selection'
import { writeDone, clickToastAction } from '../helpers/managed-combobox'
import type { ManagedOption } from '@/lib/option-lists/types'

vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn(), info: vi.fn() } }))
afterEach(cleanup)
beforeEach(() => vi.clearAllMocks())

const open = (name = 'Label') => { fireEvent.click(screen.getByRole('button', { name })); return screen.getByRole('combobox') }
const proxy = (container: HTMLElement) => container.querySelector('input[name="label_id"]') as HTMLInputElement
// Each row ends with its record count ('0', '44' …): compare the names only.
const optionNames = () => screen.getAllByRole('option').map((o) => (o.textContent ?? '').replace(/\d+\s*$/, '').trim())

// Admin-chosen order: sortOrder first, label second. "Zeta" comes BEFORE "Alpha".
const ordered: ManagedOption[] = [
  { id: 'z', label: 'Zeta', count: 0, sortOrder: 1 },
  { id: 'a', label: 'Alpha', count: 0, sortOrder: 2 },
  { id: 'm', label: 'Mid', count: 0, sortOrder: 3 },
]

describe('rev2-F: id-kind "not in list"', () => {
  it('an id that is not among the options, shown through fallbackLabel, carries the tag and keeps the id in the proxy', () => {
    const { container } = render(<ManagedCombobox ariaLabel="Label" name="label_id" valueKind="id" defaultValue="gone" fallbackLabel="Old label" options={ordered} />)
    expect(screen.getByRole('button', { name: 'Label' }).textContent).toMatch(/Old label.*not in list/)
    expect(proxy(container).value).toBe('gone')
  })
  it('an id that IS among the options shows no tag', () => {
    render(<ManagedCombobox ariaLabel="Label" name="label_id" valueKind="id" defaultValue="a" fallbackLabel="Alpha" options={ordered} />)
    const text = screen.getByRole('button', { name: 'Label' }).textContent
    expect(text).toContain('Alpha')
    expect(text).not.toContain('not in list')
  })
  it('an unknown id with no fallbackLabel shows no tag (nothing readable to flag)', () => {
    render(<ManagedCombobox ariaLabel="Label" name="label_id" valueKind="id" defaultValue="gone" options={ordered} />)
    expect(screen.getByRole('button', { name: 'Label' }).textContent).not.toContain('not in list')
  })
  it('R-T9-MINORS M1: a degraded list cannot say "not in list" (it is known-incomplete), even with a fallbackLabel', () => {
    render(<ManagedCombobox ariaLabel="Label" name="label_id" valueKind="id" defaultValue="gone" fallbackLabel="Old label" options={ordered} degraded />)
    const text = screen.getByRole('button', { name: 'Label' }).textContent
    expect(text).toContain('Old label')
    expect(text).not.toContain('not in list')
  })
  it('R-T9-MINORS M1: an EMPTY list (a pending account gets []) cannot say "not in list" either', () => {
    render(<ManagedCombobox ariaLabel="Label" name="label_id" valueKind="id" defaultValue="gone" fallbackLabel="Old label" options={[]} />)
    const text = screen.getByRole('button', { name: 'Label' }).textContent
    expect(text).toContain('Old label')
    expect(text).not.toContain('not in list')
  })
  it('no tag while the options are still loading', () => {
    render(<ManagedCombobox ariaLabel="Label" valueKind="id" defaultValue="gone" fallbackLabel="Old label" options={[]} loading />)
    expect(screen.getByRole('button', { name: 'Label' }).textContent).not.toContain('not in list')
  })
})

describe('rev2-G/O: sortItems', () => {
  it('without sortItems an added entry still sorts by label', async () => {
    const onCreate = vi.fn().mockResolvedValue({ ok: true, option: { id: 'n', label: 'Beta', count: 0 }, created: true, viaAlias: false })
    render(<ManagedCombobox ariaLabel="Label" options={[{ id: '1', label: 'Alpha' }, { id: '2', label: 'Zeta' }]} canAdd onCreate={onCreate} />)
    fireEvent.change(open(), { target: { value: 'Beta' } })
    fireEvent.click(screen.getByRole('option', { name: /Add “Beta”/ }))
    await writeDone('Label')
    open()
    expect(optionNames()).toEqual(['Alpha', 'Beta', 'Zeta'])
  })

  it('an added entry lands in comparator order (sortOrder, then label)', async () => {
    const onCreate = vi.fn().mockResolvedValue({ ok: true, option: { id: 'n', label: 'Beta', count: 0, sortOrder: 0 }, created: true, viaAlias: false })
    render(<ManagedCombobox ariaLabel="Label" options={ordered} canAdd onCreate={onCreate} sortItems={bySortOrderThenLabel} />)
    fireEvent.change(open(), { target: { value: 'Beta' } })
    fireEvent.click(screen.getByRole('option', { name: /Add “Beta”/ }))
    await writeDone('Label')
    open()
    expect(optionNames()).toEqual(['Beta', 'Zeta', 'Alpha', 'Mid']) // sortOrder 0 first; NOT label order
  })

  it('a plain rename keeps the item where its sortOrder puts it (a label sort would move it)', async () => {
    const onRename = vi.fn().mockResolvedValue({ ok: true, option: { id: 'z', label: 'Omega', sortOrder: 1 }, merged: false, from: 'Zeta', affected: 0, changeId: null })
    render(<ManagedCombobox ariaLabel="Label" options={ordered} canManage onRename={onRename} sortItems={bySortOrderThenLabel} />)
    open()
    fireEvent.click(screen.getByRole('button', { name: 'Rename Zeta' }))
    const edit = screen.getByRole('textbox', { name: 'New name for Zeta' })
    fireEvent.change(edit, { target: { value: 'Omega' } })
    fireEvent.keyDown(edit, { key: 'Enter' })
    await waitFor(() => expect(onRename).toHaveBeenCalled())
    await writeDone('Label')
    open()
    expect(optionNames()).toEqual(['Omega', 'Alpha', 'Mid'])
  })

  it('a merge into an entry this tab does not have yet inserts it in comparator order', async () => {
    const onRename = vi.fn().mockResolvedValue({ ok: true, option: { id: 'x', label: 'Newbie', sortOrder: 2 }, merged: true, from: 'Mid', affected: 3, changeId: null })
    render(<ManagedCombobox ariaLabel="Label" options={ordered} canManage onRename={onRename} sortItems={bySortOrderThenLabel} />)
    open()
    fireEvent.click(screen.getByRole('button', { name: 'Rename Mid' }))
    const edit = screen.getByRole('textbox', { name: 'New name for Mid' })
    fireEvent.change(edit, { target: { value: 'Newbie' } })
    fireEvent.keyDown(edit, { key: 'Enter' })
    await waitFor(() => expect(onRename).toHaveBeenCalled())
    await writeDone('Label')
    open()
    // Newbie has sortOrder 2 = Alpha's; label breaks the tie: Alpha before Newbie.
    expect(optionNames()).toEqual(['Zeta', 'Alpha', 'Newbie'])
  })

  it('a reload after an undo keeps comparator order even if the server hands the rows back in another order', async () => {
    const onRename = vi.fn().mockResolvedValue({ ok: true, option: { id: 'z', label: 'Omega', sortOrder: 1 }, merged: false, from: 'Zeta', affected: 0, changeId: 9 })
    const onUndo = vi.fn().mockResolvedValue({ ok: true, action: 'rename', fromLabel: 'Zeta', toLabel: 'Omega', optionId: 'z', sourceId: null, restored: 0, skipped: 0, restoredIds: {} })
    const scrambled = [ordered[2], ordered[0], ordered[1]]
    const onReload = vi.fn().mockResolvedValue({ ok: true, options: scrambled })
    render(<ManagedCombobox ariaLabel="Label" options={ordered} canManage onRename={onRename} onUndo={onUndo} onReload={onReload} sortItems={bySortOrderThenLabel} />)
    open()
    fireEvent.click(screen.getByRole('button', { name: 'Rename Zeta' }))
    const edit = screen.getByRole('textbox', { name: 'New name for Zeta' })
    fireEvent.change(edit, { target: { value: 'Omega' } })
    fireEvent.keyDown(edit, { key: 'Enter' })
    await writeDone('Label')
    const call = vi.mocked(toast.success).mock.calls.find(([, o]) => (o as { action?: unknown })?.action)
    await act(async () => { clickToastAction(call![1]) })
    await waitFor(() => expect(onReload).toHaveBeenCalled())
    await writeDone('Label')
    open()
    expect(optionNames()).toEqual(['Zeta', 'Alpha', 'Mid'])
  })
})

describe('rev2-R: historyDescription', () => {
  it('the picker-opened Recent changes dialog shows the host description', async () => {
    const fetchChanges = vi.fn().mockResolvedValue({ ok: true, changes: [] })
    render(<ManagedCombobox ariaLabel="Label" nounPlural="labels" options={ordered} canManage onUndo={vi.fn()} onFetchChanges={fetchChanges}
      historyDescription="Merges are kept here and can be undone, newest first. Plain renames and deletes are not recorded." />)
    open()
    fireEvent.click(screen.getByRole('button', { name: 'Recent changes' }))
    const dlg = await screen.findByRole('dialog', { name: 'Recent changes to labels' })
    expect(within(dlg).getByText('Merges are kept here and can be undone, newest first. Plain renames and deletes are not recorded.')).toBeTruthy()
    expect(within(dlg).queryByText(/Every rename, merge and delete is kept here/)).toBeNull()
  })
  it('without the prop the dialog keeps today\'s text', async () => {
    render(<ManagedCombobox ariaLabel="Label" nounPlural="labels" options={ordered} canManage onUndo={vi.fn()} onFetchChanges={vi.fn().mockResolvedValue({ ok: true, changes: [] })} />)
    open()
    fireEvent.click(screen.getByRole('button', { name: 'Recent changes' }))
    const dlg = await screen.findByRole('dialog', { name: 'Recent changes to labels' })
    expect(within(dlg).getByText('Every rename, merge and delete is kept here. Undo the newest change first.')).toBeTruthy()
  })
})

describe('onBusyChange: a parent form holds Save while a picker write runs (Codex re-review)', () => {
  it('reports busy for a slow Add, then not-busy only once the hidden input holds the new id', async () => {
    let finish!: (v: unknown) => void
    const onCreate = vi.fn(() => new Promise((r) => { finish = r }))
    const seen: Array<{ busy: boolean; value: string }> = []
    let input: HTMLInputElement | null = null
    const onBusyChange = vi.fn((busy: boolean) => seen.push({ busy, value: input?.value ?? '' }))
    const { container } = render(
      <ManagedCombobox ariaLabel="Label" name="label_id" valueKind="id" defaultValue="a" options={ordered}
        canAdd onCreate={onCreate as never} onBusyChange={onBusyChange} />,
    )
    input = proxy(container)
    fireEvent.change(open(), { target: { value: 'Beta' } })
    fireEvent.click(screen.getByRole('option', { name: /Add “Beta”/ }))
    await waitFor(() => expect(onBusyChange).toHaveBeenLastCalledWith(true))
    expect(input.value).toBe('a') // the old id is still what Save would submit
    await act(async () => { finish({ ok: true, option: { id: 'n', label: 'Beta', count: 0 }, created: true, viaAlias: false }) })
    await writeDone('Label')
    await waitFor(() => expect(onBusyChange).toHaveBeenLastCalledWith(false))
    expect(seen.at(-1)).toEqual({ busy: false, value: 'n' })
  })

  it('an unmount mid-write reports not-busy, so the parent Save is never left held', async () => {
    const onCreate = vi.fn(() => new Promise(() => {}))
    const onBusyChange = vi.fn()
    const { unmount } = render(
      <ManagedCombobox ariaLabel="Label" valueKind="id" options={ordered} canAdd onCreate={onCreate as never} onBusyChange={onBusyChange} />,
    )
    fireEvent.change(open(), { target: { value: 'Beta' } })
    fireEvent.click(screen.getByRole('option', { name: /Add “Beta”/ }))
    await waitFor(() => expect(onBusyChange).toHaveBeenLastCalledWith(true))
    unmount()
    expect(onBusyChange).toHaveBeenLastCalledWith(false)
  })
})
