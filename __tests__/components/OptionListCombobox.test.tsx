import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest'
import { render, screen, cleanup, fireEvent, waitFor, within, act } from '@testing-library/react'
import { toast } from 'sonner'

const add = vi.fn()
const rename = vi.fn()
const del = vi.fn()
const undo = vi.fn()
const fetchChanges = vi.fn()
const fetchList = vi.fn()
vi.mock('@/lib/option-lists/actions', () => ({
  addOptionListValue: (...a: unknown[]) => add(...a),
  renameOptionListValue: (...a: unknown[]) => rename(...a),
  deleteOptionListValue: (...a: unknown[]) => del(...a),
  undoOptionListChange: (...a: unknown[]) => undo(...a),
  fetchOptionListChanges: (...a: unknown[]) => fetchChanges(...a),
  fetchOptionList: (...a: unknown[]) => fetchList(...a),
}))
vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn(), info: vi.fn() } }))
import OptionListCombobox from '@/components/managed-combobox/OptionListCombobox'
import { writeDone, clickToastAction } from '../helpers/managed-combobox'
afterEach(cleanup)
beforeEach(() => vi.clearAllMocks())

describe('OptionListCombobox', () => {
  it('binds Add to addOptionListValue with its list key and uses the registry noun', async () => {
    add.mockResolvedValue({ ok: true, option: { id: 'n', label: 'Taytay', count: 0 }, created: true, viaAlias: false })
    render(<OptionListCombobox listKey="city" ariaLabel="City" options={[]} canAdd />)
    fireEvent.click(screen.getByRole('button', { name: 'City' }))
    fireEvent.change(screen.getByRole('combobox'), { target: { value: 'Taytay' } })
    fireEvent.click(screen.getByRole('option', { name: 'Add “Taytay” as a new city' }))
    await waitFor(() => expect(add).toHaveBeenCalledWith('city', 'Taytay'))
  })

  it('binds Rename to renameOptionListValue(listKey, option.id, label): id then label, not swapped', async () => {
    rename.mockResolvedValue({ ok: true, option: { id: '4', label: 'Cainta, Rizal' }, merged: false, from: 'Cainta', affected: 0, changeId: null })
    render(<OptionListCombobox listKey="city" ariaLabel="City" options={[{ id: '4', label: 'Cainta', count: 0 }]} canManage />)
    fireEvent.click(screen.getByRole('button', { name: 'City' }))
    fireEvent.click(screen.getByRole('button', { name: 'Rename Cainta' }))
    const edit = screen.getByRole('textbox', { name: 'New name for Cainta' })
    fireEvent.change(edit, { target: { value: 'Cainta, Rizal' } })
    fireEvent.keyDown(edit, { key: 'Enter' })
    await waitFor(() => expect(rename).toHaveBeenCalledWith('city', '4', 'Cainta, Rizal'))
    expect(rename).toHaveBeenCalledTimes(1)
  })

  it('binds Delete to deleteOptionListValue(listKey, option.id)', async () => {
    del.mockResolvedValue({ ok: true, deleted: true, changeId: null })
    render(<OptionListCombobox listKey="city" ariaLabel="City" options={[{ id: '4', label: 'Cainta', count: 0 }]} canManage />)
    fireEvent.click(screen.getByRole('button', { name: 'City' }))
    fireEvent.click(screen.getByRole('button', { name: 'Delete Cainta' }))
    const dialog = await screen.findByRole('alertdialog')
    fireEvent.click(within(dialog).getByRole('button', { name: 'Delete' }))
    await waitFor(() => expect(del).toHaveBeenCalledWith('city', '4'))
    expect(del).toHaveBeenCalledTimes(1)
  })

  it('a toast Undo after a rename calls undoOptionListChange(changeId), then re-reads the list', async () => {
    rename.mockResolvedValue({ ok: true, option: { id: '4', label: 'Cainta, Rizal' }, merged: false, from: 'Cainta', affected: 0, changeId: 31 })
    undo.mockResolvedValue({ ok: true, action: 'rename', fromLabel: 'Cainta', toLabel: 'Cainta, Rizal', optionId: '4', sourceId: null, restored: 0, skipped: 0, restoredIds: {} })
    fetchList.mockResolvedValue({ ok: true, options: [{ id: '4', label: 'Cainta', count: 0 }], perms: { canAdd: true, canManage: true } })
    render(<OptionListCombobox listKey="city" ariaLabel="City" options={[{ id: '4', label: 'Cainta', count: 0 }]} canManage />)
    fireEvent.click(screen.getByRole('button', { name: 'City' }))
    fireEvent.click(screen.getByRole('button', { name: 'Rename Cainta' }))
    const edit = screen.getByRole('textbox', { name: 'New name for Cainta' })
    fireEvent.change(edit, { target: { value: 'Cainta, Rizal' } })
    fireEvent.keyDown(edit, { key: 'Enter' })
    await waitFor(() => expect(toast.success).toHaveBeenCalled())
    // Undo is ignored while the rename's own write is still running (T-35): wait until the trigger is live again.
    await writeDone()
    const call = vi.mocked(toast.success).mock.calls.find(([, o]) => (o as { action?: unknown })?.action)!
    await act(async () => { clickToastAction(call[1]) })
    expect(undo).toHaveBeenCalledWith(31)
    await waitFor(() => expect(fetchList).toHaveBeenCalledWith('city'))
  })

  it('a failed re-read is passed on as a failure (the combobox keeps its list)', async () => {
    rename.mockResolvedValue({ ok: true, option: { id: '4', label: 'Cainta, Rizal' }, merged: false, from: 'Cainta', affected: 0, changeId: 31 })
    undo.mockResolvedValue({ ok: true, action: 'rename', fromLabel: 'Cainta', toLabel: 'Cainta, Rizal', optionId: '4', sourceId: null, restored: 0, skipped: 0, restoredIds: {} })
    fetchList.mockResolvedValue({ ok: false, error: 'nope' })
    render(<OptionListCombobox listKey="city" ariaLabel="City" options={[{ id: '4', label: 'Cainta', count: 0 }]} canManage />)
    fireEvent.click(screen.getByRole('button', { name: 'City' }))
    fireEvent.click(screen.getByRole('button', { name: 'Rename Cainta' }))
    const edit = screen.getByRole('textbox', { name: 'New name for Cainta' })
    fireEvent.change(edit, { target: { value: 'Cainta, Rizal' } })
    fireEvent.keyDown(edit, { key: 'Enter' })
    await waitFor(() => expect(toast.success).toHaveBeenCalled())
    // Undo is ignored while the rename's own write is still running (T-35): wait until the trigger is live again.
    await writeDone()
    const call = vi.mocked(toast.success).mock.calls.find(([, o]) => (o as { action?: unknown })?.action)!
    await act(async () => { clickToastAction(call[1]) })
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Undone, but the list didn’t refresh — reload the page to see it.'))
  })

  it('the Recent changes dialog reads fetchOptionListChanges(listKey)', async () => {
    fetchChanges.mockResolvedValue({ ok: true, changes: [] })
    render(<OptionListCombobox listKey="city" ariaLabel="City" options={[]} canManage />)
    fireEvent.click(screen.getByRole('button', { name: 'City' }))
    fireEvent.click(screen.getByRole('button', { name: 'Recent changes' }))
    const dlg = await screen.findByRole('dialog', { name: 'Recent changes to cities' })
    await waitFor(() => expect(fetchChanges).toHaveBeenCalledWith('city'))
    expect(await within(dlg).findByText('No changes yet.')).toBeTruthy()
  })
})
