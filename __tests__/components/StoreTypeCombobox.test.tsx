import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest'
import { render, screen, cleanup, fireEvent, waitFor, within, act } from '@testing-library/react'
import { toast } from 'sonner'

const create = vi.fn()
const rename = vi.fn()
const del = vi.fn()
const undo = vi.fn()
const fetchChanges = vi.fn()
const fetchOptions = vi.fn()
vi.mock('@/app/dashboard/admin/master-lists/store-types/actions', () => ({
  createStoreTypeInline: (...a: unknown[]) => create(...a),
  renameStoreTypeInline: (...a: unknown[]) => rename(...a),
  deleteStoreTypeInline: (...a: unknown[]) => del(...a),
  undoStoreTypeChange: (...a: unknown[]) => undo(...a),
  fetchStoreTypeChanges: (...a: unknown[]) => fetchChanges(...a),
  fetchStoreTypeOptions: (...a: unknown[]) => fetchOptions(...a),
}))
vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn(), info: vi.fn() } }))
import StoreTypeCombobox from '@/app/dashboard/admin/master-lists/store-types/StoreTypeCombobox'
import StoreForm from '@/app/dashboard/admin/master-lists/stores/StoreForm'
import { writeDone, clickToastAction } from '../helpers/managed-combobox'
import type { ManagedOption } from '@/lib/option-lists/types'
import type { ChangeRow } from '@/lib/option-lists/types'

afterEach(cleanup)
beforeEach(() => {
  vi.clearAllMocks()
  fetchChanges.mockResolvedValue({ ok: true, changes: [] })
  fetchOptions.mockResolvedValue({ ok: true, options: [] })
})

const NAME = 'Store Type'
const opts: ManagedOption[] = [
  { id: 'a', label: 'Mall', count: 2 },
  { id: 'b', label: 'Mall Branch', count: 0 },
  { id: 'k', label: 'Kiosk', count: 5 },
]
const open = () => { fireEvent.click(screen.getByRole('button', { name: NAME })); return screen.getByRole('combobox', { name: `Search ${NAME}` }) }
const proxy = (c: HTMLElement) => c.querySelector('input[name="store_type_id"]') as HTMLInputElement
const names = () => screen.getAllByRole('option').map((o) => (o.textContent ?? '').replace(/\d+\s*$/, '').trim())
const undoOutcome = (o: object = {}) => ({ ok: true as const, action: 'merge' as const, fromLabel: 'Mall', toLabel: 'Mall Branch', optionId: 'b', sourceId: 'a', restored: 2, skipped: 0, restoredIds: {}, ...o })
const HISTORY = 'Merges are kept here and can be undone, newest first. Plain renames and deletes are not recorded.'

describe('StoreTypeCombobox', () => {
  it('emits the store type ID (not the name) through the named proxy input', () => {
    const onChange = vi.fn()
    const { container } = render(<StoreTypeCombobox name="store_type_id" ariaLabel={NAME} options={opts} onChange={onChange} />)
    open()
    fireEvent.click(screen.getByRole('option', { name: /Kiosk/ }))
    expect(proxy(container).value).toBe('k')
    expect(onChange).toHaveBeenCalledWith('k', opts[2])
  })

  it('lists by name (the default order, not a custom comparator) and an added type lands alphabetically', async () => {
    create.mockResolvedValue({ ok: true, option: { id: 'n', label: 'Drive Thru', count: 0 }, created: true, viaAlias: false })
    const { container } = render(<StoreTypeCombobox name="store_type_id" ariaLabel={NAME} options={opts} canAdd />)
    fireEvent.change(open(), { target: { value: 'Drive Thru' } })
    fireEvent.click(screen.getByRole('option', { name: 'Add “Drive Thru” as a new store type' }))
    await waitFor(() => expect(create).toHaveBeenCalledWith('Drive Thru'))
    await writeDone(NAME)
    expect(proxy(container).value).toBe('n')
    open()
    expect(names()).toEqual(['Drive Thru', 'Kiosk', 'Mall', 'Mall Branch'])
  })

  it('binds Rename to renameStoreTypeInline(id, name): id first, then the new text', async () => {
    rename.mockResolvedValue({ ok: true, option: { id: 'b', label: 'Branch' }, merged: false, from: 'Mall Branch', affected: 0, changeId: null })
    render(<StoreTypeCombobox ariaLabel={NAME} options={opts} canManage />)
    open()
    fireEvent.click(screen.getByRole('button', { name: 'Rename Mall Branch' }))
    const edit = screen.getByRole('textbox', { name: 'New name for Mall Branch' })
    fireEvent.change(edit, { target: { value: 'Branch' } })
    fireEvent.keyDown(edit, { key: 'Enter' })
    await waitFor(() => expect(rename).toHaveBeenCalledWith('b', 'Branch'))
    expect(rename).toHaveBeenCalledTimes(1)
  })

  it('binds Delete to deleteStoreTypeInline(id)', async () => {
    del.mockResolvedValue({ ok: true, deleted: true, changeId: null })
    render(<StoreTypeCombobox ariaLabel={NAME} options={opts} canManage />)
    open()
    fireEvent.click(screen.getByRole('button', { name: 'Delete Mall Branch' }))
    fireEvent.click(within(await screen.findByRole('alertdialog')).getByRole('button', { name: 'Delete' }))
    await waitFor(() => expect(del).toHaveBeenCalledWith('b'))
    expect(del).toHaveBeenCalledTimes(1)
  })

  it('a delete the server refuses because stores use the type opens the in-use dialog', async () => {
    del.mockResolvedValue({ ok: true, deleted: false, usage: 2 })
    render(<StoreTypeCombobox ariaLabel={NAME} options={opts} canManage />)
    open()
    // the list showed 0 stores (stale); the server found 2 by the time it ran the delete
    fireEvent.click(screen.getByRole('button', { name: 'Delete Mall Branch' }))
    fireEvent.click(within(await screen.findByRole('alertdialog')).getByRole('button', { name: 'Delete' }))
    await waitFor(() => expect(del).toHaveBeenCalledWith('b'))
    // the "used" dialog with the count the SERVER found, and a way to merge instead; the type stays
    const blocked = await screen.findByRole('alertdialog')
    expect(blocked.textContent).toMatch(/is used by 2 records \(stores\), so it can’t be deleted/)
    expect(toast.success).not.toHaveBeenCalled()
  })

  async function mergeMallIntoBranch(extra: Record<string, unknown> = {}) {
    rename.mockResolvedValue({ ok: true, option: { id: 'b', label: 'Mall Branch' }, merged: true, from: 'Mall', affected: 2, changeId: 41 })
    const r = render(<StoreTypeCombobox name="store_type_id" ariaLabel={NAME} options={opts} defaultValue="a" canManage {...extra} />)
    open()
    fireEvent.click(screen.getByRole('button', { name: 'Rename Mall' }))
    const edit = screen.getByRole('textbox', { name: 'New name for Mall' })
    fireEvent.change(edit, { target: { value: 'mall branch' } })
    fireEvent.keyDown(edit, { key: 'Enter' })
    fireEvent.click(within(await screen.findByRole('alertdialog')).getByRole('button', { name: 'Merge' }))
    await waitFor(() => expect(proxy(r.container).value).toBe('b'))   // the selection followed the merge
    await writeDone(NAME)
    return r
  }

  it('a merge with a changeId shows the toast Undo, which calls undoStoreTypeChange with it, then re-reads the options', async () => {
    undo.mockResolvedValue(undoOutcome())
    fetchOptions.mockResolvedValue({ ok: true, options: opts })
    const { container } = await mergeMallIntoBranch()
    expect(rename).toHaveBeenCalledWith('a', 'mall branch')
    const call = vi.mocked(toast.success).mock.calls.find(([, o]) => (o as { action?: unknown })?.action)
    expect(call).toBeTruthy()
    expect(call![0]).toMatch(/Merged into “Mall Branch”/)
    await act(async () => { clickToastAction(call![1]) })
    await waitFor(() => expect(undo).toHaveBeenCalledWith(41))
    await waitFor(() => expect(fetchOptions).toHaveBeenCalled())
    await waitFor(() => expect(proxy(container).value).toBe('a'))      // the field went back to the type it came from
  })

  it('the picker\'s own Recent changes dialog uses the merge-only copy and the store-type history reader', async () => {
    render(<StoreTypeCombobox ariaLabel={NAME} options={opts} canManage />)
    open()
    fireEvent.click(screen.getByRole('button', { name: 'Recent changes' }))
    const dlg = await screen.findByRole('dialog', { name: 'Recent changes to store types' })
    expect(within(dlg).getByText(HISTORY)).toBeTruthy()
    await waitFor(() => expect(fetchChanges).toHaveBeenCalled())
  })

  it('boundRecord: undoing a merge from the dialog that restored THIS store moves the field back to the re-created type', async () => {
    const change: ChangeRow = { id: 41, action: 'merge', fromLabel: 'Mall', toLabel: 'Mall Branch', actorName: 'Admin', totalAffected: 2, createdAt: '2026-10-08T01:00:00Z', undoneAt: null, undoneByName: null, undoOf: null, blockedBy: null }
    fetchChanges.mockResolvedValue({ ok: true, changes: [change] })
    undo.mockResolvedValue(undoOutcome({ restoredIds: { stores: ['s1'] } }))
    fetchOptions.mockResolvedValue({ ok: true, options: opts })
    // The store sits on 'Mall Branch' ('b') because a merge elsewhere moved it; this tab did not make the change.
    const { container } = render(<StoreTypeCombobox name="store_type_id" ariaLabel={NAME} options={[opts[1], opts[2]]} defaultValue="b" canManage boundRecord={{ table: 'stores', id: 's1' }} />)
    open()
    fireEvent.click(screen.getByRole('button', { name: 'Recent changes' }))
    const dlg = await screen.findByRole('dialog', { name: 'Recent changes to store types' })
    fireEvent.click(await within(dlg).findByRole('button', { name: 'Undo: Merged “Mall” into “Mall Branch”' }))
    fireEvent.click(within(await screen.findByRole('alertdialog')).getByRole('button', { name: 'Undo' }))
    await waitFor(() => expect(undo).toHaveBeenCalledWith(41))
    await waitFor(() => expect(proxy(container).value).toBe('a'))
  })

  it('without canManage there is no Recent changes, Rename or Delete', () => {
    render(<StoreTypeCombobox ariaLabel={NAME} options={opts} />)
    open()
    expect(screen.queryByRole('button', { name: 'Recent changes' })).toBeNull()
    expect(screen.queryByRole('button', { name: 'Rename Mall' })).toBeNull()
  })
})

describe('StoreForm Store Type field (R-LABEL, rev2-C)', () => {
  const base = { action: vi.fn(), clients: [], detachments: [], batches: [], storeTypes: opts }

  it('a SIBLING label is associated with the picker trigger: htmlFor = trigger id, label.control is the trigger', () => {
    render(<StoreForm {...base} canEditTypes />)
    const label = screen.getByText('Store Type', { selector: 'label' }) as HTMLLabelElement
    const trigger = screen.getByRole('button', { name: NAME })
    expect(label.htmlFor).not.toBe('')
    expect(label.htmlFor).toBe(trigger.id)
    expect(label.control).toBe(trigger)
    expect(label.contains(trigger)).toBe(false)         // never a wrapping label
  })

  it('submits store_type_id as the chosen id, and the old native <select> for it is gone', () => {
    const { container } = render(<StoreForm {...base} canEditTypes defaultValues={{ store_type_id: 'k' } as never} />)
    expect(container.querySelector('select[name="store_type_id"]')).toBeNull()
    expect(proxy(container).value).toBe('k')
    expect(screen.getByRole('button', { name: NAME }).textContent).toContain('Kiosk')
  })

  it('with no type chosen the trigger shows the "— None —" placeholder; a chosen type can be cleared back to none', () => {
    const none = render(<StoreForm {...base} canEditTypes />)
    expect(screen.getByRole('button', { name: NAME }).textContent).toBe('— None —')
    expect(proxy(none.container).value).toBe('')
    cleanup()
    const { container } = render(<StoreForm {...base} canEditTypes defaultValues={{ store_type_id: 'k' } as never} />)
    open()
    fireEvent.click(screen.getByRole('button', { name: 'Clear selection' }))
    expect(proxy(container).value).toBe('')
  })

  it('a pending account (empty list) still shows the store\'s own type name, with NO "not in list" tag, and keeps the id', () => {
    const { container } = render(<StoreForm {...base} storeTypes={[]} currentStoreTypeName="Kiosk" defaultValues={{ store_type_id: 'k' } as never} />)
    const text = screen.getByRole('button', { name: NAME }).textContent
    expect(text).toContain('Kiosk')
    expect(text).not.toContain('not in list')
    expect(proxy(container).value).toBe('k')
  })

  it('the edit form passes its own store as boundRecord: an undo that restores THIS store moves the field back', async () => {
    const change: ChangeRow = { id: 41, action: 'merge', fromLabel: 'Mall', toLabel: 'Mall Branch', actorName: 'Admin', totalAffected: 2, createdAt: '2026-10-08T01:00:00Z', undoneAt: null, undoneByName: null, undoOf: null, blockedBy: null }
    fetchChanges.mockResolvedValue({ ok: true, changes: [change] })
    undo.mockResolvedValue(undoOutcome({ restoredIds: { stores: ['s1'] } }))
    fetchOptions.mockResolvedValue({ ok: true, options: opts })
    const { container } = render(<StoreForm {...base} storeTypes={[opts[1], opts[2]]} canEditTypes storeId="s1" defaultValues={{ store_type_id: 'b' } as never} />)
    open()
    fireEvent.click(screen.getByRole('button', { name: 'Recent changes' }))
    const dlg = await screen.findByRole('dialog', { name: 'Recent changes to store types' })
    fireEvent.click(await within(dlg).findByRole('button', { name: 'Undo: Merged “Mall” into “Mall Branch”' }))
    fireEvent.click(within(await screen.findByRole('alertdialog')).getByRole('button', { name: 'Undo' }))
    await waitFor(() => expect(proxy(container).value).toBe('a'))
  })

  it('canEditTypes false (the default): you can pick, but typing a new name offers no Add and no Rename / Delete / Recent changes', () => {
    render(<StoreForm {...base} />)
    fireEvent.change(open(), { target: { value: 'Brand new' } })
    expect(screen.queryByRole('option', { name: /Add “Brand new”/ })).toBeNull()
    expect(screen.queryByRole('button', { name: 'Rename Mall' })).toBeNull()
    expect(screen.queryByRole('button', { name: 'Recent changes' })).toBeNull()
  })

  it('canEditTypes true: typing a new name offers Add', () => {
    render(<StoreForm {...base} canEditTypes />)
    fireEvent.change(open(), { target: { value: 'Brand new' } })
    expect(screen.getByRole('option', { name: 'Add “Brand new” as a new store type' })).toBeTruthy()
  })

  it('a degraded list says so in the popover', () => {
    render(<StoreForm {...base} storeTypes={[]} storeTypesDegraded canEditTypes />)
    open()
    return waitFor(() => expect(screen.getByRole('status').textContent).toMatch(/Couldn’t load the list/))
  })
})
