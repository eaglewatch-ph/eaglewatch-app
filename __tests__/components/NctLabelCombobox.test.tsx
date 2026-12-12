import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest'
import { render, screen, cleanup, fireEvent, waitFor, within, act } from '@testing-library/react'
import { toast } from 'sonner'

const create = vi.fn()
const rename = vi.fn()
const del = vi.fn()
const undo = vi.fn()
const fetchChanges = vi.fn()
const fetchOptions = vi.fn()
vi.mock('@/app/dashboard/admin/non-conforming-tags/actions', () => ({
  createLabelInline: (...a: unknown[]) => create(...a),
  renameLabelInline: (...a: unknown[]) => rename(...a),
  deleteLabelInline: (...a: unknown[]) => del(...a),
  undoNctLabelChange: (...a: unknown[]) => undo(...a),
  fetchNctLabelChanges: (...a: unknown[]) => fetchChanges(...a),
  fetchNctLabelOptions: (...a: unknown[]) => fetchOptions(...a),
}))
vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn(), info: vi.fn() } }))
import NctLabelCombobox from '@/app/dashboard/admin/non-conforming-tags/NctLabelCombobox'
import NonConformingTagForm from '@/app/dashboard/admin/non-conforming-tags/NonConformingTagForm'
import { writeDone, clickToastAction } from '../helpers/managed-combobox'
import type { ManagedOption } from '@/lib/option-lists/types'

afterEach(cleanup)
beforeEach(() => {
  vi.clearAllMocks()
  fetchChanges.mockResolvedValue({ ok: true, changes: [] })
  fetchOptions.mockResolvedValue({ ok: true, options: [] })
})

const NAME = 'Label of Tag'
const opts: ManagedOption[] = [
  { id: 'l1', label: 'Late', count: 2, sortOrder: 1 },
  { id: 'l2', label: 'Tardy', count: 0, sortOrder: 2 },
  { id: 'l3', label: 'Incomplete', count: 9, locked: true, sortOrder: 3 },
]
const open = () => { fireEvent.click(screen.getByRole('button', { name: NAME })); return screen.getByRole('combobox') }
const proxy = (c: HTMLElement) => c.querySelector('input[name="label_id"]') as HTMLInputElement
const names = () => screen.getAllByRole('option').map((o) => (o.textContent ?? '').replace(/\d+\s*$/, '').trim())
const undoOutcome = (o: object = {}) => ({ ok: true as const, action: 'merge' as const, fromLabel: 'Late', toLabel: 'Tardy', optionId: 'l2', sourceId: 'l1', restored: 2, skipped: 0, restoredIds: {}, ...o })

describe('NctLabelCombobox', () => {
  it('emits the label ID (not the text) through the named proxy input', () => {
    const onChange = vi.fn()
    const { container } = render(<NctLabelCombobox name="label_id" ariaLabel={NAME} options={opts} onChange={onChange} />)
    open()
    fireEvent.click(screen.getByRole('option', { name: /Tardy/ }))
    expect(proxy(container).value).toBe('l2')
    expect(onChange).toHaveBeenCalledWith('l2', opts[1])
  })

  it('an inactive label (its id is not in the options) shows fallbackLabel with "not in list" and keeps the id', () => {
    const { container } = render(<NctLabelCombobox name="label_id" ariaLabel={NAME} options={opts} defaultValue="off" fallbackLabel="Turned off one" />)
    expect(screen.getByRole('button', { name: NAME }).textContent).toMatch(/Turned off one.*not in list/)
    expect(proxy(container).value).toBe('off')
  })

  it('a label that IS in the options shows no "not in list" tag even when fallbackLabel is passed', () => {
    render(<NctLabelCombobox name="label_id" ariaLabel={NAME} options={opts} defaultValue="l1" fallbackLabel="Late" />)
    expect(screen.getByRole('button', { name: NAME }).textContent).not.toContain('not in list')
  })

  it('a locked option renders without Rename / Delete, an ordinary one has both', () => {
    render(<NctLabelCombobox ariaLabel={NAME} options={opts} canManage />)
    open()
    expect(screen.queryByRole('button', { name: 'Rename Incomplete' })).toBeNull()
    expect(screen.queryByRole('button', { name: 'Delete Incomplete' })).toBeNull()
    expect(screen.getByRole('img', { name: /can’t be renamed or deleted/ })).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Rename Late' })).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Delete Late' })).toBeTruthy()
  })

  it('lists in the admins\' sort order, and an added label (sortOrder 0) lands first, not alphabetically', async () => {
    create.mockResolvedValue({ ok: true, option: { id: 'n', label: 'Zzz new', count: 0, sortOrder: 0 }, created: true, viaAlias: false })
    const { container } = render(<NctLabelCombobox name="label_id" ariaLabel={NAME} options={[opts[1], opts[0]]} canAdd />)
    // the options prop order is not the display order contract: ManagedCombobox shows what it is given until a mutation re-sorts
    fireEvent.change(open(), { target: { value: 'Zzz new' } })
    fireEvent.click(screen.getByRole('option', { name: 'Add “Zzz new” as a new label' }))
    await waitFor(() => expect(create).toHaveBeenCalledWith('Zzz new'))
    await writeDone(NAME)
    expect(proxy(container).value).toBe('n')
    open()
    expect(names()).toEqual(['Zzz new', 'Late', 'Tardy'])
  })

  it('binds Rename to renameLabelInline(id, label): id first, then the new text', async () => {
    rename.mockResolvedValue({ ok: true, option: { id: 'l2', label: 'Tardiness', sortOrder: 2 }, merged: false, from: 'Tardy', affected: 0, changeId: null })
    render(<NctLabelCombobox ariaLabel={NAME} options={opts} canManage />)
    open()
    fireEvent.click(screen.getByRole('button', { name: 'Rename Tardy' }))
    const edit = screen.getByRole('textbox', { name: 'New name for Tardy' })
    fireEvent.change(edit, { target: { value: 'Tardiness' } })
    fireEvent.keyDown(edit, { key: 'Enter' })
    await waitFor(() => expect(rename).toHaveBeenCalledWith('l2', 'Tardiness'))
    expect(rename).toHaveBeenCalledTimes(1)
  })

  it('binds Delete to deleteLabelInline(id)', async () => {
    del.mockResolvedValue({ ok: true, deleted: true, changeId: null })
    render(<NctLabelCombobox ariaLabel={NAME} options={opts} canManage />)
    open()
    fireEvent.click(screen.getByRole('button', { name: 'Delete Tardy' }))
    fireEvent.click(within(await screen.findByRole('alertdialog')).getByRole('button', { name: 'Delete' }))
    await waitFor(() => expect(del).toHaveBeenCalledWith('l2'))
    expect(del).toHaveBeenCalledTimes(1)
  })

  async function mergeLateIntoTardy(extra: Record<string, unknown> = {}) {
    rename.mockResolvedValue({ ok: true, option: { id: 'l2', label: 'Tardy', sortOrder: 2 }, merged: true, from: 'Late', affected: 2, changeId: 41 })
    const r = render(<NctLabelCombobox name="label_id" ariaLabel={NAME} options={opts} defaultValue="l1" canManage {...extra} />)
    open()
    fireEvent.click(screen.getByRole('button', { name: 'Rename Late' }))
    const edit = screen.getByRole('textbox', { name: 'New name for Late' })
    fireEvent.change(edit, { target: { value: 'tardy' } })
    fireEvent.keyDown(edit, { key: 'Enter' })
    fireEvent.click(within(await screen.findByRole('alertdialog')).getByRole('button', { name: 'Merge' }))
    await waitFor(() => expect(proxy(r.container).value).toBe('l2'))   // the selection followed the merge
    await writeDone(NAME)
    return r
  }

  it('a merge with a changeId shows the toast Undo, which calls undoNctLabelChange with it, then re-reads the options', async () => {
    undo.mockResolvedValue(undoOutcome())
    fetchOptions.mockResolvedValue({ ok: true, options: opts })
    const { container } = await mergeLateIntoTardy()
    expect(rename).toHaveBeenCalledWith('l1', 'tardy')
    const call = vi.mocked(toast.success).mock.calls.find(([, o]) => (o as { action?: unknown })?.action)
    expect(call).toBeTruthy()
    expect(call![0]).toMatch(/Merged into “Tardy”/)
    await act(async () => { clickToastAction(call![1]) })
    await waitFor(() => expect(undo).toHaveBeenCalledWith(41))
    await waitFor(() => expect(fetchOptions).toHaveBeenCalled())
    await waitFor(() => expect(proxy(container).value).toBe('l1'))      // the field went back to the label it came from
  })

  it('the picker\'s own Recent changes dialog uses the merge-only copy and the label history reader', async () => {
    render(<NctLabelCombobox ariaLabel={NAME} options={opts} canManage />)
    open()
    fireEvent.click(screen.getByRole('button', { name: 'Recent changes' }))
    const dlg = await screen.findByRole('dialog', { name: 'Recent changes to labels' })
    expect(within(dlg).getByText('Merges are kept here and can be undone, newest first. Plain renames and deletes are not recorded.')).toBeTruthy()
    await waitFor(() => expect(fetchChanges).toHaveBeenCalled())
  })

  it('without canManage there is no Recent changes, Rename or Delete', () => {
    render(<NctLabelCombobox ariaLabel={NAME} options={opts} />)
    open()
    expect(screen.queryByRole('button', { name: 'Recent changes' })).toBeNull()
    expect(screen.queryByRole('button', { name: 'Rename Late' })).toBeNull()
  })

  it('rename into a turned-off label (rev2-A): the error is the toast and the selected value is unchanged', async () => {
    rename.mockResolvedValue({ ok: false, error: '“Off” exists but is turned off — turn it back on under Labels.' })
    const { container } = render(<NctLabelCombobox name="label_id" ariaLabel={NAME} options={opts} defaultValue="l2" canManage />)
    open()
    fireEvent.click(screen.getByRole('button', { name: 'Rename Tardy' }))
    const edit = screen.getByRole('textbox', { name: 'New name for Tardy' })
    fireEvent.change(edit, { target: { value: 'Off' } })
    fireEvent.keyDown(edit, { key: 'Enter' })
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('“Off” exists but is turned off — turn it back on under Labels.'))
    await writeDone(NAME)
    expect(proxy(container).value).toBe('l2')
    expect(screen.getByRole('button', { name: NAME }).textContent).toContain('Tardy')
    expect(toast.success).not.toHaveBeenCalled()
  })
})

describe('NonConformingTagForm label field (R-LABEL, rev2-C)', () => {
  const guard = { id: 'g1', full_name: 'Juan', guard_code: '1' }
  const base = { action: vi.fn(), guard, labels: opts, taggedByLabel: 'Admin', today: '2026-10-08', canEdit: true }

  it('a SIBLING label is associated with the picker trigger: htmlFor = trigger id, label.control is the trigger', () => {
    render(<NonConformingTagForm {...base} canEditLabels />)
    const label = screen.getByText('Label of Tag', { selector: 'label' }) as HTMLLabelElement
    const trigger = screen.getByRole('button', { name: NAME })
    expect(label.htmlFor).not.toBe('')
    expect(label.htmlFor).toBe(trigger.id)
    expect(label.control).toBe(trigger)
    expect(label.contains(trigger)).toBe(false)         // never a wrapping label
  })

  it('submits label_id as the chosen id, and the old native <select> is gone', () => {
    const { container } = render(<NonConformingTagForm {...base} canEditLabels defaultValues={{ label_id: 'l1' }} />)
    expect(container.querySelector('select')).toBeNull()
    expect(proxy(container).value).toBe('l1')
    expect(proxy(container).required).toBe(true)
  })

  it('shows the tag\'s current label text (not the id) when it is not among the active labels', () => {
    const { container } = render(<NonConformingTagForm {...base} canEditLabels defaultValues={{ label_id: 'off' }} currentLabelText="Turned off one" />)
    expect(screen.getByRole('button', { name: NAME }).textContent).toMatch(/Turned off one.*not in list/)
    expect(proxy(container).value).toBe('off')
  })

  it('canEditLabels false: you can pick, but typing a new name offers no Add and no Rename / Delete / Recent changes', () => {
    render(<NonConformingTagForm {...base} />)
    fireEvent.change(open(), { target: { value: 'Brand new' } })
    expect(screen.queryByRole('option', { name: /Add “Brand new”/ })).toBeNull()
    expect(screen.queryByRole('button', { name: 'Rename Late' })).toBeNull()
    expect(screen.queryByRole('button', { name: 'Recent changes' })).toBeNull()
  })

  it('canEditLabels true: typing a new name offers Add', () => {
    render(<NonConformingTagForm {...base} canEditLabels />)
    fireEvent.change(open(), { target: { value: 'Brand new' } })
    expect(screen.getByRole('option', { name: 'Add “Brand new” as a new label' })).toBeTruthy()
  })

  it('a degraded list says so in the popover', () => {
    render(<NonConformingTagForm {...base} labels={[]} labelsDegraded canEditLabels />)
    open()
    return waitFor(() => expect(screen.getByRole('status').textContent).toMatch(/Couldn’t load the list/))
  })
})
