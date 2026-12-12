import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest'
import { render, screen, cleanup, fireEvent, waitFor, within, act, configure } from '@testing-library/react'
import ManagedCombobox from '@/components/ManagedCombobox'
import { writeDone, clickToastAction } from '../helpers/managed-combobox'

vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn(), info: vi.fn() } }))
// The merge-dialog waits flaked twice at the 1 s default under full-suite load: every waitFor / findBy in this
// file gets 5 s, and the test timeout (also 5 s by default) is lifted so a slow wait fails as a wait, not a timeout.
configure({ asyncUtilTimeout: 5000 })
vi.setConfig({ testTimeout: 15000 })
afterEach(cleanup)

const opts = [
  { id: '1', label: 'Makati', count: 44 },
  { id: '2', label: 'Paranaque', count: 1 },
  { id: '3', label: 'Parañaque', count: 4 },
  { id: '4', label: 'Cainta', count: 0 },
]
const open = (name = 'City') => { fireEvent.click(screen.getByRole('button', { name })); return screen.getByRole('combobox') }
const proxy = (container: HTMLElement) => container.querySelector('input[name="city"]') as HTMLInputElement

describe('ManagedCombobox', () => {
  it('filters as you type (case-insensitive)', () => {
    render(<ManagedCombobox ariaLabel="City" options={opts} />)
    fireEvent.change(open(), { target: { value: 'para' } })
    expect(screen.getAllByRole('option').map((o) => o.textContent)).toEqual([expect.stringContaining('Paranaque'), expect.stringContaining('Parañaque')])
  })

  it('selecting emits the label through the named proxy input', () => {
    const onChange = vi.fn()
    const { container } = render(<ManagedCombobox ariaLabel="City" name="city" options={opts} onChange={onChange} />)
    open(); fireEvent.click(screen.getByRole('option', { name: /Makati/ }))
    expect(proxy(container).value).toBe('Makati')
    expect(onChange).toHaveBeenCalledWith('Makati', opts[0])
  })

  it('id-kind emits the id and shows fallbackLabel for an unknown id', () => {
    const { container } = render(<ManagedCombobox ariaLabel="Label" name="city" valueKind="id" defaultValue="zz" fallbackLabel="Old label" options={opts} />)
    expect(screen.getByRole('button', { name: 'Label' }).textContent).toContain('Old label')
    expect(proxy(container).value).toBe('zz')
  })

  it('preserves a value missing from the list', () => {
    const { container } = render(<ManagedCombobox ariaLabel="City" name="city" defaultValue="Brgy 5, Tondo" options={opts} />)
    expect(screen.getByRole('button', { name: 'City' }).textContent).toMatch(/Brgy 5, Tondo.*not in list/)
    expect(proxy(container).value).toBe('Brgy 5, Tondo')
  })

  it('canonicalises a case-variant initial value', () => {
    const { container } = render(<ManagedCombobox ariaLabel="City" name="city" defaultValue=" makati " options={opts} />)
    expect(proxy(container).value).toBe('Makati')
  })

  it('required proxy input is :invalid when empty, valid after picking', () => {
    const { container } = render(<form><ManagedCombobox ariaLabel="City" name="city" required options={opts} /></form>)
    const form = container.querySelector('form')!
    expect(form.checkValidity()).toBe(false)
    expect(form.querySelector(':invalid')).toBe(proxy(container))
    open(); fireEvent.click(screen.getByRole('option', { name: /Cainta/ }))
    expect(form.checkValidity()).toBe(true)
  })

  it('Add of an old spelling selects the entry it was merged into and says so', async () => {
    const { toast } = await import('sonner')
    const onCreate = vi.fn().mockResolvedValue({ ok: true, option: { id: '3', label: 'Parañaque', count: 0 }, created: false, viaAlias: true })
    const { container } = render(<ManagedCombobox ariaLabel="City" name="city" options={opts.filter((o) => o.id === '1' || o.id === '4')} canAdd onCreate={onCreate} noun="city" />)
    fireEvent.change(open(), { target: { value: 'paranaque' } })
    fireEvent.click(screen.getByRole('option', { name: 'Add “paranaque” as a new city' }))
    await waitFor(() => expect(proxy(container).value).toBe('Parañaque'))
    expect(toast.info).toHaveBeenCalledWith('“paranaque” was merged into “Parañaque” — selected that.')
  })

  it('a locked option has no rename/delete, but is selectable and a merge target', async () => {
    const locked = [...opts, { id: '5', label: 'Pending Resignation', count: 7, locked: true }]
    const onChange = vi.fn()
    render(<ManagedCombobox ariaLabel="City" options={locked} canManage onChange={onChange} onRename={vi.fn()} onDelete={vi.fn()} />)
    open()
    expect(screen.queryByRole('button', { name: 'Rename Pending Resignation' })).toBeNull()
    expect(screen.queryByRole('button', { name: 'Delete Pending Resignation' })).toBeNull()
    expect(screen.getByRole('button', { name: 'Rename Makati' })).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Delete Paranaque' }))
    const dialog = await screen.findByRole('alertdialog')
    fireEvent.click(within(dialog).getByRole('button', { name: 'Merge into' }))
    expect(screen.getByRole('option', { name: /Pending Resignation/ })).toBeTruthy()
  })

  it('offers Add “x” when nothing matches and creates + selects it', async () => {
    const onCreate = vi.fn().mockResolvedValue({ ok: true, option: { id: '9', label: 'Taytay, Rizal', count: 0 }, created: true, viaAlias: false })
    const { container } = render(<ManagedCombobox ariaLabel="City" name="city" options={opts} canAdd onCreate={onCreate} noun="city" />)
    fireEvent.change(open(), { target: { value: 'Taytay, Rizal' } })
    fireEvent.click(screen.getByRole('option', { name: 'Add “Taytay, Rizal” as a new city' }))
    await waitFor(() => expect(proxy(container).value).toBe('Taytay, Rizal'))
    expect(onCreate).toHaveBeenCalledWith('Taytay, Rizal')
  })

  it('does not offer Add when the typed text matches an option case-insensitively', () => {
    render(<ManagedCombobox ariaLabel="City" options={opts} canAdd onCreate={vi.fn()} />)
    fireEvent.change(open(), { target: { value: 'MAKATI' } })
    expect(screen.queryByRole('option', { name: /^Add/ })).toBeNull()
  })

  it('free-text mode offers Use, not Add', () => {
    const { container } = render(<ManagedCombobox ariaLabel="City" name="city" options={opts} allowFreeText />)
    fireEvent.change(open(), { target: { value: 'Binangonan' } })
    expect(screen.queryByRole('option', { name: /^Add/ })).toBeNull()
    fireEvent.click(screen.getByRole('option', { name: 'Use “Binangonan”' }))
    expect(proxy(container).value).toBe('Binangonan')
  })

  it('hides rename/delete without canManage', () => {
    render(<ManagedCombobox ariaLabel="City" options={opts} />)
    open()
    expect(screen.queryByRole('button', { name: 'Rename Makati' })).toBeNull()
  })

  it('rename into an existing entry asks to merge, then merges', async () => {
    const onRename = vi.fn().mockResolvedValue({ ok: true, option: { id: '3', label: 'Parañaque' }, merged: true, from: 'Paranaque', affected: 1 })
    const { container } = render(<ManagedCombobox ariaLabel="City" name="city" defaultValue="Paranaque" options={opts} canManage onRename={onRename} usageLabel="detachments" />)
    open()
    fireEvent.click(screen.getByRole('button', { name: 'Rename Paranaque' }))
    const edit = screen.getByRole('textbox', { name: 'New name for Paranaque' })
    fireEvent.change(edit, { target: { value: 'parañaque' } })
    fireEvent.keyDown(edit, { key: 'Enter' })
    const dialog = await screen.findByRole('alertdialog')
    expect(dialog.textContent).toContain('Merge “Paranaque” into “Parañaque”?')
    expect(dialog.textContent).toContain('1 record (detachments) will change to “Parañaque”')
    fireEvent.click(within(dialog).getByRole('button', { name: 'Merge' }))
    await waitFor(() => expect(proxy(container).value).toBe('Parañaque'))
    expect(onRename).toHaveBeenCalledWith(opts[1], 'parañaque')
  })

  it('rename to the same label is a no-op', () => {
    const onRename = vi.fn()
    render(<ManagedCombobox ariaLabel="City" options={opts} canManage onRename={onRename} />)
    open()
    fireEvent.click(screen.getByRole('button', { name: 'Rename Makati' }))
    const edit = screen.getByRole('textbox', { name: 'New name for Makati' })
    fireEvent.change(edit, { target: { value: '  Makati ' } })
    fireEvent.keyDown(edit, { key: 'Enter' })
    expect(onRename).not.toHaveBeenCalled()
    expect(screen.queryByRole('alertdialog')).toBeNull()
  })

  it('rename of an unused entry runs without a confirm', async () => {
    const onRename = vi.fn().mockResolvedValue({ ok: true, option: { id: '4', label: 'Cainta, Rizal' }, merged: false, from: 'Cainta', affected: 0 })
    render(<ManagedCombobox ariaLabel="City" options={opts} canManage onRename={onRename} />)
    open()
    fireEvent.click(screen.getByRole('button', { name: 'Rename Cainta' }))
    const edit = screen.getByRole('textbox', { name: 'New name for Cainta' })
    fireEvent.change(edit, { target: { value: 'Cainta, Rizal' } })
    fireEvent.keyDown(edit, { key: 'Enter' })
    await waitFor(() => expect(onRename).toHaveBeenCalled())
    expect(screen.queryByRole('alertdialog')).toBeNull()
  })

  it('delete of a used entry is blocked and offers Merge into…', async () => {
    const onRename = vi.fn().mockResolvedValue({ ok: true, option: { id: '3', label: 'Parañaque' }, merged: true, from: 'Paranaque', affected: 1 })
    const onDelete = vi.fn()
    render(<ManagedCombobox ariaLabel="City" options={opts} canManage onRename={onRename} onDelete={onDelete} usageLabel="detachments" />)
    open()
    fireEvent.click(screen.getByRole('button', { name: 'Delete Paranaque' }))
    const dialog = await screen.findByRole('alertdialog')
    expect(dialog.textContent).toContain('“Paranaque” is used by 1 record (detachments), so it can’t be deleted.')
    fireEvent.click(within(dialog).getByRole('button', { name: 'Merge into' }))
    fireEvent.click(screen.getByRole('option', { name: /Parañaque/ }))
    fireEvent.click(within(dialog).getByRole('button', { name: 'Merge' }))
    await waitFor(() => expect(onRename).toHaveBeenCalledWith(opts[1], 'Parañaque'))
    expect(onDelete).not.toHaveBeenCalled()
  })

  it('delete of an unused entry confirms, then removes it', async () => {
    const onDelete = vi.fn().mockResolvedValue({ ok: true, deleted: true })
    render(<ManagedCombobox ariaLabel="City" options={opts} canManage onDelete={onDelete} />)
    open()
    fireEvent.click(screen.getByRole('button', { name: 'Delete Cainta' }))
    const dialog = await screen.findByRole('alertdialog')
    fireEvent.click(within(dialog).getByRole('button', { name: 'Delete' }))
    await waitFor(() => expect(onDelete).toHaveBeenCalledWith(opts[3]))
    // The call starts before its result is applied; the dialog closes in the same update
    // that removes the option, so wait for that instead of racing it.
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    await writeDone() // the trigger is disabled while the write runs (T-18)
    open()
    expect(screen.queryByRole('option', { name: /Cainta/ })).toBeNull()
  })

  it('delete that the server blocks shows the merge dialog', async () => {
    const onDelete = vi.fn().mockResolvedValue({ ok: true, deleted: false, usage: 2 })
    render(<ManagedCombobox ariaLabel="City" options={opts} canManage onDelete={onDelete} onRename={vi.fn()} usageLabel="detachments" />)
    open()
    fireEvent.click(screen.getByRole('button', { name: 'Delete Cainta' }))
    fireEvent.click(within(await screen.findByRole('alertdialog')).getByRole('button', { name: 'Delete' }))
    await waitFor(() => expect(screen.getByRole('alertdialog').textContent).toContain('is used by 2 records'))
  })

  it('Escape closes the popover without bubbling', () => {
    const outer = vi.fn()
    render(<div onKeyDown={outer}><ManagedCombobox ariaLabel="City" options={opts} /></div>)
    fireEvent.keyDown(open(), { key: 'Escape' })
    expect(screen.queryByRole('combobox')).toBeNull()
    expect(outer).not.toHaveBeenCalled()
  })

  it('Enter on a no-match query triggers Add', async () => {
    const onCreate = vi.fn().mockResolvedValue({ ok: true, option: { id: '9', label: 'Taytay', count: 0 }, created: true, viaAlias: false })
    render(<ManagedCombobox ariaLabel="City" options={opts} canAdd onCreate={onCreate} />)
    const input = open()
    fireEvent.change(input, { target: { value: 'Taytay' } })
    fireEvent.keyDown(input, { key: 'Enter' })
    await waitFor(() => expect(onCreate).toHaveBeenCalledWith('Taytay'))
  })
  it('inside a <form>: Enter in the search and rename inputs never submits, and no button is a submit button', async () => {
    const submit = vi.fn((e: React.FormEvent) => e.preventDefault())
    const onRename = vi.fn()
    render(<form onSubmit={submit}><ManagedCombobox ariaLabel="City" options={opts} canManage onRename={onRename} onDelete={vi.fn()} /></form>)
    const search = open()
    fireEvent.change(search, { target: { value: 'zzz' } }) // no match, no action row
    expect(fireEvent.keyDown(search, { key: 'Enter' })).toBe(false) // preventDefault called
    expect(submit).not.toHaveBeenCalled()
    fireEvent.change(search, { target: { value: '' } })
    fireEvent.click(screen.getByRole('button', { name: 'Rename Makati' }))
    expect(fireEvent.keyDown(screen.getByRole('textbox', { name: 'New name for Makati' }), { key: 'Escape' })).toBe(false)
    fireEvent.click(screen.getByRole('button', { name: 'Rename Makati' }))
    expect(fireEvent.keyDown(screen.getByRole('textbox', { name: 'New name for Makati' }), { key: 'Enter' })).toBe(false)
    fireEvent.click(screen.getByRole('button', { name: 'Rename Makati' }))
    expect(submit).not.toHaveBeenCalled()
    for (const b of Array.from(document.querySelectorAll('button'))) expect(b.getAttribute('type')).toBe('button')
    fireEvent.click(screen.getByRole('button', { name: 'Rename Cainta' }))
    for (const b of Array.from(document.querySelectorAll('button'))) expect(b.getAttribute('type')).toBe('button')
    fireEvent.click(screen.getByRole('button', { name: 'Delete Makati' }))
    await screen.findByRole('alertdialog')
    for (const b of Array.from(document.querySelectorAll('button'))) expect(b.getAttribute('type')).toBe('button')
    expect(submit).not.toHaveBeenCalled()
  })

  it('Escape in the rename input cancels the edit only (popover stays open, event does not bubble)', () => {
    const outer = vi.fn()
    render(<div onKeyDown={outer}><ManagedCombobox ariaLabel="City" options={opts} canManage onRename={vi.fn()} /></div>)
    open()
    fireEvent.click(screen.getByRole('button', { name: 'Rename Makati' }))
    fireEvent.keyDown(screen.getByRole('textbox', { name: 'New name for Makati' }), { key: 'Escape' })
    expect(screen.queryByRole('textbox', { name: 'New name for Makati' })).toBeNull()
    expect(screen.getByRole('combobox')).toBeTruthy()
    expect(outer).not.toHaveBeenCalled()
  })

  it('trigger is named by ariaLabel; search box is named Search <ariaLabel>', () => {
    render(<ManagedCombobox ariaLabel="City" options={opts} />)
    expect(open('City').getAttribute('aria-label')).toBe('Search City')
    expect(screen.getByRole('listbox')).toBeTruthy()
  })

  it('shows at most 200 options', () => {
    const many = Array.from({ length: 250 }, (_, i) => ({ id: String(i), label: `Place ${i}` }))
    render(<ManagedCombobox ariaLabel="City" options={many} />)
    open()
    expect(screen.getAllByRole('option')).toHaveLength(200)
  })

  it('no match and no add/free-text: says No matches. and offers no row', () => {
    render(<ManagedCombobox ariaLabel="City" options={opts} />)
    fireEvent.change(open(), { target: { value: 'zzz' } })
    expect(screen.queryAllByRole('option')).toHaveLength(0)
    expect(screen.getByText('No matches.')).toBeTruthy()
  })

  it('Add is not offered without onCreate even when canAdd', () => {
    render(<ManagedCombobox ariaLabel="City" options={opts} canAdd />)
    fireEvent.change(open(), { target: { value: 'zzz' } })
    expect(screen.queryByRole('option', { name: /^Add/ })).toBeNull()
  })

  it('Clear selection appears when allowClear (default !required) and a value is set, and clears', () => {
    const onChange = vi.fn()
    const { container } = render(<ManagedCombobox ariaLabel="City" name="city" defaultValue="Makati" options={opts} onChange={onChange} />)
    open()
    fireEvent.click(screen.getByRole('button', { name: 'Clear selection' }))
    expect(proxy(container).value).toBe('')
    expect(onChange).toHaveBeenCalledWith('', null)
  })

  it('no Clear selection when required, or when nothing is selected', () => {
    const { unmount } = render(<ManagedCombobox ariaLabel="City" defaultValue="Makati" required options={opts} />)
    open()
    expect(screen.queryByRole('button', { name: 'Clear selection' })).toBeNull()
    unmount()
    render(<ManagedCombobox ariaLabel="City" options={opts} />)
    open()
    expect(screen.queryByRole('button', { name: 'Clear selection' })).toBeNull()
  })

  it('id-kind selecting emits the id', () => {
    const onChange = vi.fn()
    const { container } = render(<ManagedCombobox ariaLabel="City" name="city" valueKind="id" options={opts} onChange={onChange} />)
    open(); fireEvent.click(screen.getByRole('option', { name: /Cainta/ }))
    expect(proxy(container).value).toBe('4')
    expect(onChange).toHaveBeenCalledWith('4', opts[3])
    expect(screen.getByRole('button', { name: 'City' }).textContent).toContain('Cainta')
  })

  it('controlled value drives the proxy input', () => {
    const { container, rerender } = render(<ManagedCombobox ariaLabel="City" name="city" value="Makati" options={opts} />)
    expect(proxy(container).value).toBe('Makati')
    rerender(<ManagedCombobox ariaLabel="City" name="city" value="Cainta" options={opts} />)
    expect(proxy(container).value).toBe('Cainta')
  })

  it('proxy input is a validatable text input, not readOnly, aria-hidden', () => {
    const { container } = render(<ManagedCombobox ariaLabel="City" name="city" required options={opts} />)
    const p = proxy(container)
    expect(p.type).toBe('text')
    expect(p.readOnly).toBe(false)
    expect(p.getAttribute('aria-hidden')).toBe('true')
    expect(p.tabIndex).toBe(-1)
    expect(p.required).toBe(true)
  })

  it('Add of an existing entry (created:false, no alias) selects it, keeps its count, and says so', async () => {
    const { toast } = await import('sonner')
    const onCreate = vi.fn().mockResolvedValue({ ok: true, option: { id: '1', label: 'Makati', count: 0 }, created: false, viaAlias: false })
    const onChange = vi.fn()
    const { container } = render(<ManagedCombobox ariaLabel="City" name="city" options={opts} canAdd onCreate={onCreate} noun="city" onChange={onChange} />)
    // typed with a stray char that still filters to nothing client-side, to force the Add row
    fireEvent.change(open(), { target: { value: 'Makatii' } })
    fireEvent.click(screen.getByRole('option', { name: 'Add “Makatii” as a new city' }))
    await waitFor(() => expect(proxy(container).value).toBe('Makati'))
    expect(toast.info).toHaveBeenCalledWith('“Makati” is already in the list — selected it.')
    expect(onChange).toHaveBeenCalledWith('Makati', opts[0]) // the existing option (count 44), not the count-0 one
  })

  it('Add of an existing entry leaves that entry\'s own count in the list (not the count-0 the action reports) (T-12)', async () => {
    const onCreate = vi.fn().mockResolvedValue({ ok: true, option: { id: '1', label: 'Makati', count: 0 }, created: false, viaAlias: false })
    const { container } = render(<ManagedCombobox ariaLabel="City" name="city" options={opts} canAdd onCreate={onCreate} noun="city" />)
    fireEvent.change(open(), { target: { value: 'Makatii' } })
    fireEvent.click(screen.getByRole('option', { name: 'Add “Makatii” as a new city' }))
    await waitFor(() => expect(proxy(container).value).toBe('Makati'))
    await writeDone()
    open()
    const row = screen.getAllByRole('option').find((o) => within(o).queryByText('Makati') !== null)! // the label element, exact text (not a 'Makatii' row)
    expect(row.textContent).toContain('44')
    expect(row.textContent).not.toMatch(/Makati\s*0$/)
  })

  it('a successful Add inserts the option in sorted order', async () => {
    const onCreate = vi.fn().mockResolvedValue({ ok: true, option: { id: '9', label: 'bacoor', count: 0 }, created: true, viaAlias: false })
    render(<ManagedCombobox ariaLabel="City" options={opts} canAdd onCreate={onCreate} noun="city" />)
    fireEvent.change(open(), { target: { value: 'bacoor' } })
    fireEvent.click(screen.getByRole('option', { name: 'Add “bacoor” as a new city' }))
    await waitFor(() => expect(screen.getByRole('button', { name: 'City' }).textContent).toContain('bacoor'))
    await writeDone()
    open()
    expect(screen.getAllByRole('option').map((o) => o.textContent)[0]).toContain('bacoor')
  })

  it('a failed Add toasts the error and leaves the popover open with the query intact', async () => {
    const { toast } = await import('sonner')
    const onCreate = vi.fn().mockResolvedValue({ ok: false, error: 'Nope.' })
    render(<ManagedCombobox ariaLabel="City" options={opts} canAdd onCreate={onCreate} noun="city" />)
    fireEvent.change(open(), { target: { value: 'Taytay' } })
    fireEvent.click(screen.getByRole('option', { name: 'Add “Taytay” as a new city' }))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Nope.'))
    expect((screen.getByRole('combobox') as HTMLInputElement).value).toBe('Taytay')
  })

  it('arrow keys move over the options and the action row, Enter picks', async () => {
    const onCreate = vi.fn().mockResolvedValue({ ok: true, option: { id: '9', label: 'Mak', count: 0 }, created: true, viaAlias: false })
    const onChange = vi.fn()
    render(<ManagedCombobox ariaLabel="City" options={opts} canAdd onCreate={onCreate} onChange={onChange} />)
    const input = open()
    fireEvent.change(input, { target: { value: 'mak' } }) // Makati + action row (no exact match)
    fireEvent.keyDown(input, { key: 'ArrowDown' }) // → action row
    fireEvent.keyDown(input, { key: 'ArrowDown' }) // clamped
    expect(input.getAttribute('aria-activedescendant')).toMatch(/-opt-1$/)
    fireEvent.keyDown(input, { key: 'ArrowUp' })
    expect(input.getAttribute('aria-activedescendant')).toMatch(/-opt-0$/)
    fireEvent.keyDown(input, { key: 'Enter' })
    expect(onChange).toHaveBeenCalledWith('Makati', opts[0])
    expect(onCreate).not.toHaveBeenCalled()
  })

  it('clicking outside closes the popover', () => {
    render(<div><span data-testid="out">x</span><ManagedCombobox ariaLabel="City" options={opts} /></div>)
    open()
    fireEvent.mouseDown(screen.getByTestId('out'))
    expect(screen.queryByRole('combobox')).toBeNull()
  })

  it('opening a dialog closes the popover', async () => {
    render(<ManagedCombobox ariaLabel="City" options={opts} canManage onDelete={vi.fn()} />)
    open()
    fireEvent.click(screen.getByRole('button', { name: 'Delete Cainta' }))
    await screen.findByRole('alertdialog')
    expect(screen.queryByRole('combobox')).toBeNull()
  })

  it('rename of a used entry confirms first, reports the count, and moves the selection', async () => {
    const { toast } = await import('sonner')
    const onRename = vi.fn().mockResolvedValue({ ok: true, option: { id: '1', label: 'Makati City' }, merged: false, from: 'Makati', affected: 44 })
    const onChange = vi.fn()
    const { container } = render(<ManagedCombobox ariaLabel="City" name="city" defaultValue="Makati" options={opts} canManage onRename={onRename} onChange={onChange} usageLabel="detachments, employees" />)
    open()
    fireEvent.click(screen.getByRole('button', { name: 'Rename Makati' }))
    const edit = screen.getByRole('textbox', { name: 'New name for Makati' })
    fireEvent.change(edit, { target: { value: 'Makati City' } })
    fireEvent.keyDown(edit, { key: 'Enter' })
    const dialog = await screen.findByRole('alertdialog')
    expect(onRename).not.toHaveBeenCalled()
    expect(dialog.textContent).toContain('Rename “Makati” to “Makati City”?')
    expect(dialog.textContent).toContain('44 records (detachments, employees) will be updated.')
    fireEvent.click(within(dialog).getByRole('button', { name: 'Rename' }))
    await waitFor(() => expect(proxy(container).value).toBe('Makati City'))
    expect(onChange).toHaveBeenCalledWith('Makati City', expect.objectContaining({ id: '1', label: 'Makati City' }))
    expect(toast.success).toHaveBeenCalledWith('Renamed — 44 records updated.')
  })

  it('a merge adds the count to the target, removes the source and reports it', async () => {
    const { toast } = await import('sonner')
    const onRename = vi.fn().mockResolvedValue({ ok: true, option: { id: '3', label: 'Parañaque' }, merged: true, from: 'Paranaque', affected: 1 })
    render(<ManagedCombobox ariaLabel="City" options={opts} canManage onRename={onRename} />)
    open()
    fireEvent.click(screen.getByRole('button', { name: 'Rename Paranaque' }))
    const edit = screen.getByRole('textbox', { name: 'New name for Paranaque' })
    fireEvent.change(edit, { target: { value: 'Parañaque' } })
    fireEvent.keyDown(edit, { key: 'Enter' })
    fireEvent.click(within(await screen.findByRole('alertdialog')).getByRole('button', { name: 'Merge' }))
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Merged into “Parañaque” — 1 record updated.'))
    await writeDone()
    open()
    expect(screen.queryByRole('option', { name: /^Paranaque/ })).toBeNull()
    expect(screen.getByRole('option', { name: /Parañaque/ }).textContent).toContain('5')
  })

  it('a failed rename toasts the error and changes nothing', async () => {
    const { toast } = await import('sonner')
    const onRename = vi.fn().mockResolvedValue({ ok: false, error: 'Boom.' })
    render(<ManagedCombobox ariaLabel="City" name="city" defaultValue="Cainta" options={opts} canManage onRename={onRename} />)
    open()
    fireEvent.click(screen.getByRole('button', { name: 'Rename Cainta' }))
    const edit = screen.getByRole('textbox', { name: 'New name for Cainta' })
    fireEvent.change(edit, { target: { value: 'Cainta 2' } })
    fireEvent.keyDown(edit, { key: 'Enter' })
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Boom.'))
    expect(screen.getByRole('button', { name: 'City' }).textContent).toContain('Cainta')
  })

  it('deleting the selected entry clears the selection', async () => {
    const onChange = vi.fn()
    const onDelete = vi.fn().mockResolvedValue({ ok: true, deleted: true, changeId: 1 })
    const { container } = render(<ManagedCombobox ariaLabel="City" name="city" defaultValue="Cainta" options={opts} canManage onDelete={onDelete} onChange={onChange} />)
    open()
    fireEvent.click(screen.getByRole('button', { name: 'Delete Cainta' }))
    fireEvent.click(within(await screen.findByRole('alertdialog')).getByRole('button', { name: 'Delete' }))
    await waitFor(() => expect(proxy(container).value).toBe(''))
    expect(onChange).toHaveBeenCalledWith('', null)
  })

  it('the server-blocked delete updates the option count', async () => {
    const onDelete = vi.fn().mockResolvedValue({ ok: true, deleted: false, usage: 2 })
    render(<ManagedCombobox ariaLabel="City" options={opts} canManage onDelete={onDelete} onRename={vi.fn()} />)
    open()
    fireEvent.click(screen.getByRole('button', { name: 'Delete Cainta' }))
    fireEvent.click(within(await screen.findByRole('alertdialog')).getByRole('button', { name: 'Delete' }))
    await waitFor(() => expect(screen.getByRole('alertdialog').textContent).toContain('is used by 2 records'))
    // The blocked body renders before the delete transition settles, and Cancel stays
    // disabled until it does — a click before then is ignored and the dialog never closes.
    await waitFor(() => expect(within(screen.getByRole('alertdialog')).getByRole('button', { name: 'Cancel' })).toBeEnabled())
    fireEvent.click(within(screen.getByRole('alertdialog')).getByRole('button', { name: 'Cancel' }))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    open()
    expect(screen.getByRole('option', { name: /Cainta/ }).textContent).toContain('2')
  })

  it('the Merge button stays disabled until a target is picked', async () => {
    render(<ManagedCombobox ariaLabel="City" options={opts} canManage onRename={vi.fn()} onDelete={vi.fn()} />)
    open()
    fireEvent.click(screen.getByRole('button', { name: 'Delete Paranaque' }))
    const dialog = await screen.findByRole('alertdialog')
    expect((within(dialog).getByRole('button', { name: 'Merge' }) as HTMLButtonElement).disabled).toBe(true)
    fireEvent.click(within(dialog).getByRole('button', { name: 'Merge into' }))
    expect(screen.queryByRole('option', { name: /^Paranaque/ })).toBeNull() // the source is not a target
    fireEvent.click(screen.getByRole('option', { name: /Cainta/ }))
    expect((within(dialog).getByRole('button', { name: 'Merge' }) as HTMLButtonElement).disabled).toBe(false)
  })

  it('while a callback is pending every row button and dialog action is disabled', async () => {
    let finish!: (v: unknown) => void
    const onDelete = vi.fn().mockReturnValue(new Promise((r) => { finish = r }))
    render(<ManagedCombobox ariaLabel="City" options={opts} canManage onDelete={onDelete} onRename={vi.fn()} />)
    open()
    fireEvent.click(screen.getByRole('button', { name: 'Delete Cainta' }))
    const dialog = await screen.findByRole('alertdialog')
    fireEvent.click(within(dialog).getByRole('button', { name: 'Delete' }))
    await waitFor(() => expect((within(dialog).getByRole('button', { name: 'Delete' }) as HTMLButtonElement).disabled).toBe(true))
    expect((within(dialog).getByRole('button', { name: 'Cancel' }) as HTMLButtonElement).disabled).toBe(true)
    finish({ ok: true, deleted: true, changeId: 1 })
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
  })

  it('row buttons are disabled while a rename runs', async () => {
    let finish!: (v: unknown) => void
    const onRename = vi.fn().mockReturnValue(new Promise((r) => { finish = r }))
    render(<ManagedCombobox ariaLabel="City" options={opts} canManage onRename={onRename} onDelete={vi.fn()} />)
    open()
    fireEvent.click(screen.getByRole('button', { name: 'Rename Cainta' }))
    const edit = screen.getByRole('textbox', { name: 'New name for Cainta' })
    fireEvent.change(edit, { target: { value: 'Cainta 2' } })
    fireEvent.keyDown(edit, { key: 'Enter' })
    await waitFor(() => expect((screen.getByRole('button', { name: 'Delete Makati' }) as HTMLButtonElement).disabled).toBe(true))
    expect((screen.getByRole('button', { name: 'Rename Makati' }) as HTMLButtonElement).disabled).toBe(true)
    finish({ ok: true, option: { id: '4', label: 'Cainta 2' }, merged: false, from: 'Cainta', affected: 0, changeId: null })
    await writeDone() // a successful rename closes the menu (T-40): reopen to see the buttons are live again
    open()
    expect((screen.getByRole('button', { name: 'Delete Makati' }) as HTMLButtonElement).disabled).toBe(false)
  })

  it('a locked option shows a lock glyph with the explanatory title', () => {
    render(<ManagedCombobox ariaLabel="City" options={[{ id: '5', label: 'Pending Resignation', count: 7, locked: true }]} canManage onRename={vi.fn()} onDelete={vi.fn()} />)
    open()
    expect(document.querySelector('[title="Used by name in reports — can’t be renamed or deleted"]')).not.toBeNull()
  })

  it('syncs when the options prop is replaced', () => {
    const { rerender } = render(<ManagedCombobox ariaLabel="City" options={opts} />)
    const next = [{ id: '8', label: 'Pasig' }]
    rerender(<ManagedCombobox ariaLabel="City" options={next} />)
    open()
    expect(screen.getAllByRole('option').map((o) => o.textContent)).toEqual([expect.stringContaining('Pasig')])
  })

  describe('a rejected callback (deploy / network blip) is toasted, not thrown', () => {
    const FAIL = 'Couldn’t save — try again.'
    const unhandled = vi.fn()
    const onUnhandled = (e: unknown) => unhandled(e)
    beforeEach(() => { unhandled.mockClear(); process.on('unhandledRejection', onUnhandled) })
    afterEach(() => { process.off('unhandledRejection', onUnhandled) })
    const tick = () => new Promise((r) => setTimeout(r, 20))

    it('onCreate rejects: toast, popover stays open with the query, still usable', async () => {
      const { toast } = await import('sonner')
      vi.mocked(toast.error).mockClear()
      const onCreate = vi.fn().mockRejectedValueOnce(new Error('Failed to fetch')).mockResolvedValueOnce({ ok: true, option: { id: '9', label: 'Taytay', count: 0 }, created: true, viaAlias: false })
      const { container } = render(<ManagedCombobox ariaLabel="City" name="city" options={opts} canAdd onCreate={onCreate} noun="city" />)
      fireEvent.change(open(), { target: { value: 'Taytay' } })
      fireEvent.click(screen.getByRole('option', { name: 'Add “Taytay” as a new city' }))
      await waitFor(() => expect(toast.error).toHaveBeenCalledWith(FAIL))
      await tick()
      expect((screen.getByRole('combobox') as HTMLInputElement).value).toBe('Taytay')
      const add = screen.getByRole('option', { name: 'Add “Taytay” as a new city' })
      await waitFor(() => expect((add as HTMLButtonElement).disabled).toBe(false)) // busy state reset
      fireEvent.click(add)
      await waitFor(() => expect(proxy(container).value).toBe('Taytay'))
      expect(unhandled).not.toHaveBeenCalled()
    })

    it('onRename rejects: toast, dialog closes, nothing changed, still usable', async () => {
      const { toast } = await import('sonner')
      vi.mocked(toast.error).mockClear()
      const onRename = vi.fn().mockRejectedValue(new Error('Failed to fetch'))
      render(<ManagedCombobox ariaLabel="City" name="city" defaultValue="Makati" options={opts} canManage onRename={onRename} onDelete={vi.fn()} />)
      open()
      fireEvent.click(screen.getByRole('button', { name: 'Rename Makati' }))
      const edit = screen.getByRole('textbox', { name: 'New name for Makati' })
      fireEvent.change(edit, { target: { value: 'Makati City' } })
      fireEvent.keyDown(edit, { key: 'Enter' })
      fireEvent.click(within(await screen.findByRole('alertdialog')).getByRole('button', { name: 'Rename' }))
      await waitFor(() => expect(toast.error).toHaveBeenCalledWith(FAIL))
      await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
      // the dialog can be gone a render BEFORE the write's transition ends; the trigger stays disabled (busy) until then
      await waitFor(() => expect((screen.getByRole('button', { name: 'City' }) as HTMLButtonElement).disabled).toBe(false))
      expect(screen.getByRole('button', { name: 'City' }).textContent).toContain('Makati')
      // The catch path closes the dialog after an await inside the transition (committed at once); the trigger
      // re-enables only when the transition ends. Under load open() could click it while still disabled.
      await waitFor(() => expect((screen.getByRole('button', { name: 'City' }) as HTMLButtonElement).disabled).toBe(false))
      open()
      expect((screen.getByRole('button', { name: 'Rename Cainta' }) as HTMLButtonElement).disabled).toBe(false)
      await tick()
      expect(unhandled).not.toHaveBeenCalled()
    })

    it('onRename rejects on the no-confirm path too (unused entry)', async () => {
      const { toast } = await import('sonner')
      vi.mocked(toast.error).mockClear()
      render(<ManagedCombobox ariaLabel="City" options={opts} canManage onRename={vi.fn().mockRejectedValue(new Error('x'))} />)
      open()
      fireEvent.click(screen.getByRole('button', { name: 'Rename Cainta' }))
      const edit = screen.getByRole('textbox', { name: 'New name for Cainta' })
      fireEvent.change(edit, { target: { value: 'Cainta 2' } })
      fireEvent.keyDown(edit, { key: 'Enter' })
      await waitFor(() => expect(toast.error).toHaveBeenCalledWith(FAIL))
      await tick()
      expect(unhandled).not.toHaveBeenCalled()
    })

    it('onDelete rejects: toast, dialog closes, option still listed, still usable', async () => {
      const { toast } = await import('sonner')
      vi.mocked(toast.error).mockClear()
      const onDelete = vi.fn().mockRejectedValue(new Error('Failed to fetch'))
      render(<ManagedCombobox ariaLabel="City" options={opts} canManage onDelete={onDelete} />)
      open()
      fireEvent.click(screen.getByRole('button', { name: 'Delete Cainta' }))
      fireEvent.click(within(await screen.findByRole('alertdialog')).getByRole('button', { name: 'Delete' }))
      await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Couldn’t delete “Cainta” — try again, or reload the page if it keeps failing.')) // T-22: names the entry, says what to do
      await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
      // the dialog can be gone a render BEFORE the write's transition ends; the trigger stays disabled (busy) until then
      await waitFor(() => expect((screen.getByRole('button', { name: 'City' }) as HTMLButtonElement).disabled).toBe(false))
      open()
      expect(screen.getByRole('option', { name: /Cainta/ })).toBeTruthy()
      expect((screen.getByRole('button', { name: 'Delete Cainta' }) as HTMLButtonElement).disabled).toBe(false)
      await tick()
      expect(unhandled).not.toHaveBeenCalled()
    })
  })

})

// Task 8c1: small behaviour findings left by PR 1's final review.
describe('ManagedCombobox behaviour fixes (8c1)', () => {
  const renameTo = (from: string, to: string) => {
    const edit = screen.getByRole('textbox', { name: `New name for ${from}` })
    fireEvent.change(edit, { target: { value: to } })
    fireEvent.keyDown(edit, { key: 'Enter' })
  }
  const ok = (o: Record<string, unknown>) => ({ ok: true, merged: false, from: '', affected: 0, changeId: null, ...o })

  it('T-17: canManage without onRename / onDelete renders no dead Rename / Delete buttons', () => {
    const { unmount } = render(<ManagedCombobox ariaLabel="City" options={opts} canManage onDelete={vi.fn()} />)
    open()
    expect(screen.getByRole('button', { name: 'Delete Makati' })).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'Rename Makati' })).toBeNull()
    unmount()
    render(<ManagedCombobox ariaLabel="City" options={opts} canManage onRename={vi.fn()} />)
    open()
    expect(screen.getByRole('button', { name: 'Rename Makati' })).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'Delete Makati' })).toBeNull()
  })

  it('T-18: the trigger and Clear selection are disabled while a callback is pending', async () => {
    let finish!: (v: unknown) => void
    const onCreate = vi.fn().mockReturnValue(new Promise((r) => { finish = r }))
    render(<ManagedCombobox ariaLabel="City" name="city" defaultValue="Makati" options={opts} canAdd onCreate={onCreate} noun="city" />)
    fireEvent.change(open(), { target: { value: 'Taytay' } })
    fireEvent.click(screen.getByRole('option', { name: 'Add “Taytay” as a new city' }))
    await waitFor(() => expect((screen.getByRole('button', { name: 'City' }) as HTMLButtonElement).disabled).toBe(true))
    expect((screen.getByRole('button', { name: 'Clear selection' }) as HTMLButtonElement).disabled).toBe(true)
    finish({ ok: true, option: { id: '9', label: 'Taytay', count: 0 }, created: true, viaAlias: false })
    await writeDone()
  })

  it('T-19: an id-kind plain rename tells the host the selected entry’s new label', async () => {
    const onRename = vi.fn().mockResolvedValue(ok({ option: { id: '4', label: 'Cainta, Rizal' }, from: 'Cainta' }))
    const onChange = vi.fn()
    render(<ManagedCombobox ariaLabel="City" name="city" valueKind="id" defaultValue="4" options={opts} canManage onRename={onRename} onChange={onChange} />)
    open()
    fireEvent.click(screen.getByRole('button', { name: 'Rename Cainta' }))
    renameTo('Cainta', 'Cainta, Rizal')
    await waitFor(() => expect(onChange).toHaveBeenCalledWith('4', expect.objectContaining({ id: '4', label: 'Cainta, Rizal' })))
  })

  it('T-14: after Add the field emits the server’s canonical label, not this tab’s stale one', async () => {
    // Another tab renamed id 1 to “Makati City”; this tab still lists “Makati” and the user types it.
    const onCreate = vi.fn().mockResolvedValue({ ok: true, option: { id: '1', label: 'Makati City', count: 0 }, created: false, viaAlias: false })
    const onChange = vi.fn()
    const { container } = render(<ManagedCombobox ariaLabel="City" name="city" options={opts} canAdd onCreate={onCreate} noun="city" onChange={onChange} />)
    fireEvent.change(open(), { target: { value: 'Makatii' } })
    fireEvent.click(screen.getByRole('option', { name: 'Add “Makatii” as a new city' }))
    await waitFor(() => expect(proxy(container).value).toBe('Makati City'))
    expect(onChange).toHaveBeenCalledWith('Makati City', expect.objectContaining({ id: '1', label: 'Makati City', count: 44 }))
    await writeDone()
    open()
    expect(screen.getByRole('option', { name: /Makati City/ })).toBeTruthy() // the list learned it too
  })

  describe('T-40: a successful rename closes the menu and returns focus to the trigger', () => {
    it('an unused inline rename', async () => {
      const onRename = vi.fn().mockResolvedValue(ok({ option: { id: '4', label: 'Cainta, Rizal' }, from: 'Cainta' }))
      render(<ManagedCombobox ariaLabel="City" options={opts} canManage onRename={onRename} />)
      open()
      fireEvent.click(screen.getByRole('button', { name: 'Rename Cainta' }))
      renameTo('Cainta', 'Cainta, Rizal')
      await waitFor(() => expect(screen.queryByRole('combobox')).toBeNull())
      const trigger = screen.getByRole('button', { name: 'City' })
      await waitFor(() => expect(document.activeElement).toBe(trigger))
      expect(trigger.getAttribute('aria-expanded')).toBe('false')
    })

    it('a used rename confirmed in the dialog', async () => {
      const onRename = vi.fn().mockResolvedValue(ok({ option: { id: '1', label: 'Makati City' }, from: 'Makati', affected: 44 }))
      render(<ManagedCombobox ariaLabel="City" options={opts} canManage onRename={onRename} />)
      open()
      fireEvent.click(screen.getByRole('button', { name: 'Rename Makati' }))
      renameTo('Makati', 'Makati City')
      fireEvent.click(within(await screen.findByRole('alertdialog')).getByRole('button', { name: 'Rename' }))
      await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
      const trigger = screen.getByRole('button', { name: 'City' })
      await waitFor(() => expect(document.activeElement).toBe(trigger))
      expect(trigger.getAttribute('aria-expanded')).toBe('false')
    })

    it('a failed rename does not steal focus', async () => {
      render(<ManagedCombobox ariaLabel="City" options={opts} canManage onRename={vi.fn().mockResolvedValue({ ok: false, error: 'Boom.' })} />)
      open()
      fireEvent.click(screen.getByRole('button', { name: 'Rename Cainta' }))
      renameTo('Cainta', 'Cainta 2')
      const { toast } = await import('sonner')
      await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Boom.'))
      expect(document.activeElement).not.toBe(screen.getByRole('button', { name: 'City' }))
    })
  })

  describe('a rename that is still running (T-15 / T-35)', () => {
    const pendingRename = async (extra: Record<string, unknown> = {}) => {
      let finish!: (v: unknown) => void
      const onRename = vi.fn()
        .mockResolvedValueOnce(ok({ option: { id: '4', label: 'Cainta, Rizal' }, from: 'Cainta', changeId: 12 }))
        .mockReturnValueOnce(new Promise((r) => { finish = r }))
      const onUndo = vi.fn().mockResolvedValue({ ok: true, action: 'rename', fromLabel: 'Cainta', toLabel: 'Cainta, Rizal', optionId: '4', sourceId: null, restored: 0, skipped: 0, restoredIds: {} })
      const view = render(<ManagedCombobox ariaLabel="City" name="city" options={opts} canManage onRename={onRename} onUndo={onUndo} {...extra} />)
      vi.mocked((await import('sonner')).toast.success).mockClear()
      const trigger = screen.getByRole('button', { name: 'City' })
      const ensureOpen = () => { if (trigger.getAttribute('aria-expanded') !== 'true') fireEvent.click(trigger) }
      ensureOpen()
      fireEvent.click(screen.getByRole('button', { name: 'Rename Cainta' }))
      renameTo('Cainta', 'Cainta, Rizal')
      const { toast } = await import('sonner')
      await waitFor(() => expect(toast.success).toHaveBeenCalled())
      const call = vi.mocked(toast.success).mock.calls.find(([, o]) => (o as { action?: unknown })?.action)!
      const clickUndo = () => clickToastAction(call[1])
      // Wait out the first rename's own pending window before starting the second.
      await waitFor(() => {
        ensureOpen()
        expect((screen.getByRole('button', { name: 'Rename Cainta, Rizal' }) as HTMLButtonElement).disabled).toBe(false)
      })
      fireEvent.click(screen.getByRole('button', { name: 'Rename Cainta, Rizal' }))
      renameTo('Cainta, Rizal', 'Cainta B')
      await waitFor(() => expect(onRename).toHaveBeenCalledTimes(2))
      return { ...view, onUndo, finish, clickUndo, ensureOpen }
    }

    it('T-35: a toast Undo clicked inside the window does not run, and the rename lands', async () => {
      const { onUndo, finish, clickUndo, ensureOpen } = await pendingRename()
      let click!: MouseEvent
      await act(async () => { click = clickUndo() })
      expect(onUndo).not.toHaveBeenCalled()
      expect(click.defaultPrevented).toBe(true) // tells sonner to keep the toast (see ManagedCombobox.toast.test.tsx)
      const { toast } = await import('sonner')
      expect(toast.info).toHaveBeenCalledWith('Wait for the current change to finish, then undo.', { id: 'managed-combobox-undo-wait' })
      finish(ok({ option: { id: '4', label: 'Cainta B' }, from: 'Cainta, Rizal' }))
      await writeDone()
      ensureOpen()
      expect(screen.getByRole('option', { name: /Cainta B/ })).toBeTruthy()
      expect(screen.queryByRole('option', { name: /Cainta, Rizal/ })).toBeNull()
    })

    it('T-15: options that arrive while it runs are not overwritten by its result', async () => {
      const { rerender, finish, ensureOpen } = await pendingRename()
      const fresh = [...opts, { id: '8', label: 'Pasig', count: 3 }]
      rerender(<ManagedCombobox ariaLabel="City" name="city" options={fresh} canManage onRename={vi.fn()} onUndo={vi.fn()} />)
      finish(ok({ option: { id: '4', label: 'Cainta B' }, from: 'Cainta, Rizal' }))
      await writeDone()
      ensureOpen()
      expect(screen.getByRole('option', { name: /Pasig/ })).toBeTruthy()
      expect(screen.getByRole('option', { name: /Cainta B/ })).toBeTruthy()
    })
  })

  it('R-LOADING-FLAG: an existing value shows no “not in list” flag while the list is still loading', () => {
    const { rerender } = render(<ManagedCombobox ariaLabel="City" defaultValue="Brgy 5, Tondo" options={[]} loading />)
    const trigger = screen.getByRole('button', { name: 'City' })
    expect(trigger.textContent).toContain('Brgy 5, Tondo')
    expect(trigger.textContent).not.toMatch(/not in list/)
    rerender(<ManagedCombobox ariaLabel="City" defaultValue="Brgy 5, Tondo" options={opts} loading={false} />)
    expect(screen.getByRole('button', { name: 'City' }).textContent).toMatch(/not in list/)
  })
})
