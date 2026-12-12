// Task 8c2: keyboard / focus behaviour (T-16, T-39 focus half), the rejected-delete copy (T-22),
// the "list couldn't load" notice (T-27) and the alias-already-in-list case (T-21).
import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest'
import { render, screen, cleanup, fireEvent, waitFor, within, act, configure } from '@testing-library/react'
import ManagedCombobox from '@/components/ManagedCombobox'
import { writeDone, clickToastAction } from '../helpers/managed-combobox'
import { toast } from 'sonner'

vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn(), info: vi.fn() } }))
configure({ asyncUtilTimeout: 5000 })
vi.setConfig({ testTimeout: 15000 })
afterEach(cleanup)
beforeEach(() => vi.clearAllMocks())

const opts = [
  { id: '1', label: 'Makati', count: 44 },
  { id: '2', label: 'Paranaque', count: 1 },
  { id: '3', label: 'Parañaque', count: 4 },
  { id: '4', label: 'Cainta', count: 0 },
]
const trigger = () => screen.getByRole('button', { name: 'City' })
const open = () => { fireEvent.click(trigger()); return screen.getByRole('combobox') }
const proxy = (c: HTMLElement) => c.querySelector('input[name="city"]') as HTMLInputElement
const ok = (o: Record<string, unknown>) => ({ ok: true, merged: false, from: '', affected: 0, changeId: null, ...o })
const typeNewName = (from: string, to: string) => {
  const edit = screen.getByRole('textbox', { name: `New name for ${from}` })
  fireEvent.change(edit, { target: { value: to } })
  fireEvent.keyDown(edit, { key: 'Enter' })
}
const closed = () => expect(screen.queryByRole('combobox')).toBeNull()
const onTrigger = () => waitFor(() => expect(document.activeElement).toBe(trigger()))

// Watches every DOM change (each React commit) and records whether focus was on <body> at that moment, so a
// gap between "the focused element went away" and "focus was put back" shows up even if it lasts one commit.
// It also does what a browser does and jsdom does not: an element that becomes disabled while focused loses focus.
// `commits: false` samples only the points the test names: a modal dialog that closes hands focus back on the next
// tick (Radix), so one commit in between is how every Radix dialog behaves.
function watchFocus({ commits = true } = {}) {
  const samples: string[] = []
  const sample = (why: string) => {
    if (document.activeElement === document.body || document.activeElement === null) samples.push(why)
  }
  const mo = new MutationObserver((records) => {
    for (const r of records) {
      const el = r.target as HTMLButtonElement | HTMLInputElement
      if (r.attributeName === 'disabled' && el.disabled && el === document.activeElement) {
        // jsdom cannot blur a disabled element, so lift the flag for the blur.
        el.disabled = false
        el.blur()
        el.disabled = true
      }
    }
    if (commits) sample('commit')
  })
  mo.observe(document.body, { childList: true, subtree: true, attributes: true })
  return { sample, samples, stop: () => mo.disconnect() }
}

describe('T-16: Escape closes the popover from any focus inside it, and focus goes back to the trigger', () => {
  it('Escape on an option button closes the popover and focuses the trigger', async () => {
    const outer = vi.fn()
    render(<div onKeyDown={outer}><ManagedCombobox ariaLabel="City" options={opts} canManage onRename={vi.fn()} onDelete={vi.fn()} /></div>)
    open()
    const row = screen.getByRole('option', { name: /Makati/ })
    row.focus()
    fireEvent.keyDown(row, { key: 'Escape' })
    closed()
    await onTrigger()
    expect(outer).not.toHaveBeenCalled()
  })

  it('Escape on a Rename / Delete icon button closes the popover and focuses the trigger', async () => {
    render(<ManagedCombobox ariaLabel="City" options={opts} canManage onRename={vi.fn()} onDelete={vi.fn()} />)
    for (const name of ['Rename Makati', 'Delete Makati']) {
      open()
      const btn = screen.getByRole('button', { name })
      btn.focus()
      fireEvent.keyDown(btn, { key: 'Escape' })
      closed()
      await onTrigger()
    }
  })

  it('Escape on the search input closes it and focuses the trigger', async () => {
    render(<ManagedCombobox ariaLabel="City" options={opts} />)
    fireEvent.keyDown(open(), { key: 'Escape' })
    closed()
    await onTrigger()
  })

  it('Escape in the rename editor cancels the edit and keeps focus inside; a second Escape closes', async () => {
    const outer = vi.fn()
    render(<div onKeyDown={outer}><ManagedCombobox ariaLabel="City" options={opts} canManage onRename={vi.fn()} /></div>)
    open()
    fireEvent.click(screen.getByRole('button', { name: 'Rename Makati' }))
    const edit = screen.getByRole('textbox', { name: 'New name for Makati' })
    edit.focus()
    fireEvent.keyDown(edit, { key: 'Escape' })
    expect(screen.queryByRole('textbox', { name: 'New name for Makati' })).toBeNull()
    expect(screen.getByRole('combobox')).toBeTruthy()
    // The editor was removed from the page: focus must have moved to a live control, or a 2nd Escape goes nowhere.
    await waitFor(() => expect(document.activeElement).not.toBe(document.body))
    expect(screen.getByRole('combobox').parentElement!.parentElement!.contains(document.activeElement)).toBe(true)
    fireEvent.keyDown(document.activeElement!, { key: 'Escape' })
    closed()
    await onTrigger()
    expect(outer).not.toHaveBeenCalled()
  })

  it('the Cancel button of the editor also leaves focus inside the popover', async () => {
    render(<ManagedCombobox ariaLabel="City" options={opts} canManage onRename={vi.fn()} />)
    open()
    fireEvent.click(screen.getByRole('button', { name: 'Rename Makati' }))
    const cancel = screen.getByRole('button', { name: 'Cancel renaming Makati' })
    cancel.focus()
    fireEvent.click(cancel)
    await waitFor(() => expect(document.activeElement).not.toBe(document.body))
  })

  describe('focus returns to the trigger on every other way of closing', () => {
    it('picking an option', async () => {
      render(<ManagedCombobox ariaLabel="City" options={opts} />)
      open()
      fireEvent.click(screen.getByRole('option', { name: /Makati/ }))
      closed()
      await onTrigger()
    })

    it('Clear selection', async () => {
      render(<ManagedCombobox ariaLabel="City" defaultValue="Makati" options={opts} />)
      open()
      fireEvent.click(screen.getByRole('button', { name: 'Clear selection' }))
      closed()
      await onTrigger()
    })

    it('Use “x” (free text)', async () => {
      render(<ManagedCombobox ariaLabel="City" options={opts} allowFreeText />)
      fireEvent.change(open(), { target: { value: 'Binangonan' } })
      fireEvent.click(screen.getByRole('option', { name: 'Use “Binangonan”' }))
      closed()
      await onTrigger()
    })

    it('Enter on the highlighted option', async () => {
      render(<ManagedCombobox ariaLabel="City" options={opts} />)
      fireEvent.keyDown(open(), { key: 'Enter' })
      closed()
      await onTrigger()
    })

    it('a finished Add', async () => {
      const onCreate = vi.fn().mockResolvedValue({ ok: true, option: { id: '9', label: 'Taytay', count: 0 }, created: true, viaAlias: false })
      render(<ManagedCombobox ariaLabel="City" options={opts} canAdd onCreate={onCreate} noun="city" />)
      fireEvent.change(open(), { target: { value: 'Taytay' } })
      fireEvent.click(screen.getByRole('option', { name: 'Add “Taytay” as a new city' }))
      await waitFor(() => closed())
      await onTrigger()
    })

    it('a finished delete (confirmed in the dialog)', async () => {
      render(<ManagedCombobox ariaLabel="City" options={opts} canManage onDelete={vi.fn().mockResolvedValue({ ok: true, deleted: true, changeId: null })} />)
      open()
      fireEvent.click(screen.getByRole('button', { name: 'Delete Cainta' }))
      fireEvent.click(within(await screen.findByRole('alertdialog')).getByRole('button', { name: 'Delete' }))
      await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
      await onTrigger()
    })

    it('cancelling a confirm dialog', async () => {
      render(<ManagedCombobox ariaLabel="City" options={opts} canManage onDelete={vi.fn()} />)
      open()
      fireEvent.click(screen.getByRole('button', { name: 'Delete Cainta' }))
      fireEvent.click(within(await screen.findByRole('alertdialog')).getByRole('button', { name: 'Cancel' }))
      await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
      await onTrigger()
    })

    it('closing the Recent changes dialog', async () => {
      render(<ManagedCombobox ariaLabel="City" options={opts} canManage onUndo={vi.fn()} nounPlural="cities"
        onFetchChanges={vi.fn().mockResolvedValue({ ok: true, changes: [] })} />)
      open()
      fireEvent.click(screen.getByRole('button', { name: 'Recent changes' }))
      const dlg = await screen.findByRole('dialog', { name: 'Recent changes to cities' })
      fireEvent.click(within(dlg).getByRole('button', { name: 'Close' }))
      await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
      await onTrigger()
    })

    describe('a dialog write that FAILS gives focus back to the trigger once it is enabled again', () => {
      it('a rejected delete', async () => {
        render(<ManagedCombobox ariaLabel="City" options={opts} canManage onDelete={vi.fn().mockRejectedValue(new Error('Failed to fetch'))} />)
        open()
        fireEvent.click(screen.getByRole('button', { name: 'Delete Cainta' }))
        fireEvent.click(within(await screen.findByRole('alertdialog')).getByRole('button', { name: 'Delete' }))
        await waitFor(() => expect(toast.error).toHaveBeenCalled())
        await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
        await writeDone()
        await onTrigger()
      })

      it('a delete the server refuses (ok: false)', async () => {
        render(<ManagedCombobox ariaLabel="City" options={opts} canManage onDelete={vi.fn().mockResolvedValue({ ok: false, error: 'Nope.' })} />)
        open()
        fireEvent.click(screen.getByRole('button', { name: 'Delete Cainta' }))
        fireEvent.click(within(await screen.findByRole('alertdialog')).getByRole('button', { name: 'Delete' }))
        await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Nope.'))
        await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
        await writeDone()
        await onTrigger()
      })

      it('a rejected rename confirmed in the dialog', async () => {
        render(<ManagedCombobox ariaLabel="City" options={opts} canManage onRename={vi.fn().mockRejectedValue(new Error('x'))} />)
        open()
        fireEvent.click(screen.getByRole('button', { name: 'Rename Makati' }))
        typeNewName('Makati', 'Makati City')
        fireEvent.click(within(await screen.findByRole('alertdialog')).getByRole('button', { name: 'Rename' }))
        await waitFor(() => expect(toast.error).toHaveBeenCalled())
        await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
        await writeDone()
        await onTrigger()
      })
    })

    it('a click outside, on nothing focusable', async () => {
      render(<div><ManagedCombobox ariaLabel="City" options={opts} /><p>elsewhere</p></div>)
      open()
      fireEvent.mouseDown(screen.getByText('elsewhere'))
      closed()
      await onTrigger()
    })

    it('a click outside, on another control, leaves focus on that control', async () => {
      render(<div><ManagedCombobox ariaLabel="City" options={opts} /><button type="button">Next field</button></div>)
      open()
      const other = screen.getByRole('button', { name: 'Next field' })
      fireEvent.mouseDown(other)
      other.focus() // the browser moves focus there as the mousedown's default action
      closed()
      await new Promise((r) => setTimeout(r, 30))
      expect(document.activeElement).toBe(other)
    })

    it('clicking the trigger again closes it and keeps focus there', async () => {
      render(<ManagedCombobox ariaLabel="City" options={opts} />)
      open()
      trigger().focus()
      fireEvent.click(trigger())
      closed()
      await onTrigger()
    })
  })

  it('aria-activedescendant is not set while the rename editor is open, and is back after it', () => {
    render(<ManagedCombobox ariaLabel="City" options={opts} canManage onRename={vi.fn()} />)
    const search = open()
    const active = search.getAttribute('aria-activedescendant')
    expect(active).toBeTruthy()
    expect(document.getElementById(active!)).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Rename Makati' }))
    expect(search.getAttribute('aria-activedescendant')).toBeNull()
    fireEvent.keyDown(screen.getByRole('textbox', { name: 'New name for Makati' }), { key: 'Escape' })
    const back = screen.getByRole('combobox').getAttribute('aria-activedescendant')
    expect(back && document.getElementById(back)).toBeTruthy()
  })
})

describe('T-39 (focus half): focus is never dropped on <body> around a create / rename / undo', () => {
  it('create: from the Add click to the trigger being enabled again', async () => {
    let finish!: (v: unknown) => void
    const onCreate = vi.fn().mockReturnValue(new Promise((r) => { finish = r }))
    render(<ManagedCombobox ariaLabel="City" name="city" options={opts} canAdd onCreate={onCreate} noun="city" />)
    const w = watchFocus()
    fireEvent.change(open(), { target: { value: 'Taytay' } })
    const add = screen.getByRole('option', { name: 'Add “Taytay” as a new city' })
    add.focus() // a real click focuses the button it lands on …
    fireEvent.click(add)
    await waitFor(() => expect((trigger() as HTMLButtonElement).disabled).toBe(true))
    // … and a browser drops focus when that button becomes disabled. The picker must have moved it first.
    await act(async () => {})
    w.sample('pending')
    await act(async () => { finish({ ok: true, option: { id: '9', label: 'Taytay', count: 0 }, created: true, viaAlias: false }) })
    await writeDone()
    w.sample('settled')
    w.stop()
    expect(w.samples).toEqual([])
    expect(document.activeElement).toBe(trigger())
  })

  it('inline rename of an unused entry: editor to trigger, never <body>', async () => {
    let finish!: (v: unknown) => void
    const onRename = vi.fn().mockReturnValue(new Promise((r) => { finish = r }))
    render(<ManagedCombobox ariaLabel="City" options={opts} canManage onRename={onRename} />)
    open()
    fireEvent.click(screen.getByRole('button', { name: 'Rename Cainta' }))
    screen.getByRole('textbox', { name: 'New name for Cainta' }).focus()
    const w = watchFocus()
    typeNewName('Cainta', 'Cainta, Rizal')
    await waitFor(() => expect(onRename).toHaveBeenCalled())
    await act(async () => {})
    w.sample('pending')
    await act(async () => { finish(ok({ option: { id: '4', label: 'Cainta, Rizal' }, from: 'Cainta' })) })
    await writeDone()
    w.sample('settled')
    w.stop()
    expect(w.samples).toEqual([])
    expect(document.activeElement).toBe(trigger())
  })

  it('rename confirmed in the dialog: dialog to trigger, never <body>', async () => {
    let finish!: (v: unknown) => void
    const onRename = vi.fn().mockReturnValue(new Promise((r) => { finish = r }))
    render(<ManagedCombobox ariaLabel="City" options={opts} canManage onRename={onRename} />)
    open()
    fireEvent.click(screen.getByRole('button', { name: 'Rename Makati' }))
    typeNewName('Makati', 'Makati City')
    const dialog = await screen.findByRole('alertdialog')
    const confirmBtn = within(dialog).getByRole('button', { name: 'Rename' })
    confirmBtn.focus()
    const w = watchFocus({ commits: false })
    fireEvent.click(confirmBtn)
    await waitFor(() => expect(onRename).toHaveBeenCalled())
    await act(async () => {})
    w.sample('pending')
    expect(dialog.contains(document.activeElement)).toBe(true) // still inside the dialog, which holds the focus trap
    await act(async () => { finish(ok({ option: { id: '1', label: 'Makati City' }, from: 'Makati', affected: 44 })) })
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    await writeDone()
    w.sample('settled')
    w.stop()
    expect(w.samples).toEqual([])
    expect(document.activeElement).toBe(trigger())
  })

  it('a FAILED inline rename keeps focus inside the open popover', async () => {
    render(<ManagedCombobox ariaLabel="City" options={opts} canManage onRename={vi.fn().mockResolvedValue({ ok: false, error: 'Boom.' })} />)
    open()
    fireEvent.click(screen.getByRole('button', { name: 'Rename Cainta' }))
    screen.getByRole('textbox', { name: 'New name for Cainta' }).focus()
    typeNewName('Cainta', 'Cainta 2')
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Boom.'))
    await writeDone()
    await waitFor(() => expect(document.activeElement).not.toBe(document.body))
    expect(screen.getByRole('combobox')).toBeTruthy()
  })

  it('toast Undo: focus lost while the undo ran comes back to the trigger', async () => {
    let finish!: (v: unknown) => void
    const onRename = vi.fn().mockResolvedValue(ok({ option: { id: '4', label: 'Cainta, Rizal' }, from: 'Cainta', changeId: 12 }))
    const onUndo = vi.fn().mockReturnValue(new Promise((r) => { finish = r }))
    render(<ManagedCombobox ariaLabel="City" options={opts} canManage onRename={onRename} onUndo={onUndo} />)
    open()
    fireEvent.click(screen.getByRole('button', { name: 'Rename Cainta' }))
    typeNewName('Cainta', 'Cainta, Rizal')
    await waitFor(() => expect(toast.success).toHaveBeenCalled())
    await writeDone()
    await onTrigger()
    const call = vi.mocked(toast.success).mock.calls.find(([, o]) => (o as { action?: unknown })?.action)!
    await act(async () => { clickToastAction(call[1]) })
    await waitFor(() => expect((trigger() as HTMLButtonElement).disabled).toBe(true))
    // A browser drops focus from a trigger that has just been disabled.
    await act(async () => {
      const el = document.activeElement as HTMLButtonElement
      el.disabled = false // jsdom cannot blur a disabled element
      el.blur()
      el.disabled = true
    })
    expect(document.activeElement).toBe(document.body)
    await act(async () => { finish({ ok: true, action: 'rename', fromLabel: 'Cainta', toLabel: 'Cainta, Rizal', optionId: '4', sourceId: null, restored: 0, skipped: 0, restoredIds: {} }) })
    await writeDone()
    await onTrigger()
  })
})

describe('T-22: a rejected delete says what happened and what to do', () => {
  it('names the entry, says it was not deleted, and tells the user to retry or reload', async () => {
    render(<ManagedCombobox ariaLabel="City" options={opts} canManage onDelete={vi.fn().mockRejectedValue(new Error('Failed to fetch'))} />)
    open()
    fireEvent.click(screen.getByRole('button', { name: 'Delete Cainta' }))
    fireEvent.click(within(await screen.findByRole('alertdialog')).getByRole('button', { name: 'Delete' }))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Couldn’t delete “Cainta” — try again, or reload the page if it keeps failing.'))
  })

  it('a rejected rename keeps the generic save copy', async () => {
    render(<ManagedCombobox ariaLabel="City" options={opts} canManage onRename={vi.fn().mockRejectedValue(new Error('x'))} />)
    open()
    fireEvent.click(screen.getByRole('button', { name: 'Rename Cainta' }))
    typeNewName('Cainta', 'Cainta 2')
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Couldn’t save — try again.'))
  })
})

describe('T-21: Add of an old spelling whose entry is already in the list', () => {
  it('selects that entry once (no duplicate row), keeps its count, and says it was merged', async () => {
    const onCreate = vi.fn().mockResolvedValue({ ok: true, option: { id: '3', label: 'Parañaque', count: 0 }, created: false, viaAlias: true })
    const onChange = vi.fn()
    const { container } = render(<ManagedCombobox ariaLabel="City" name="city" options={opts} canAdd onCreate={onCreate} noun="city" onChange={onChange} />)
    // The typed spelling matches no listed label; the server resolves it (an alias) to an entry that IS listed.
    fireEvent.change(open(), { target: { value: 'Paranaque city' } })
    fireEvent.click(screen.getByRole('option', { name: 'Add “Paranaque city” as a new city' }))
    await waitFor(() => expect(proxy(container).value).toBe('Parañaque'))
    expect(onChange).toHaveBeenCalledWith('Parañaque', expect.objectContaining({ id: '3', label: 'Parañaque', count: 4 }))
    expect(toast.info).toHaveBeenCalledWith('“Paranaque city” was merged into “Parañaque” — selected that.')
    await writeDone()
    open()
    expect(screen.getAllByRole('option', { name: /Parañaque/ })).toHaveLength(1)
  })
})

describe('T-27: a list that could not load says so, without blocking', () => {
  const NOTICE_FREE = 'Couldn’t load the list — you can still type a value.'
  const NOTICE_PICK = 'Couldn’t load the list — reload the page to pick from it.'

  it('shows a status notice inside the popover (free text: says the user can type)', async () => {
    render(<ManagedCombobox ariaLabel="City" options={[]} degraded allowFreeText />)
    expect(screen.queryByRole('status')).toBeNull() // only inside the popover
    open()
    expect(await within(screen.getByRole('status')).findByText(NOTICE_FREE)).toBeTruthy()
    expect(screen.getByRole('status').closest('[role="listbox"]')).toBeNull() // not a listbox child
  })

  it('without free text it does not promise typing', async () => {
    render(<ManagedCombobox ariaLabel="City" options={[]} degraded />)
    open()
    await waitFor(() => expect(screen.getByRole('status').textContent).toBe(NOTICE_PICK))
  })

  it('stays usable: typing still offers Use “x” and picking it works', () => {
    const { container } = render(<ManagedCombobox ariaLabel="City" name="city" options={[]} degraded allowFreeText />)
    fireEvent.change(open(), { target: { value: 'Binangonan' } })
    fireEvent.click(screen.getByRole('option', { name: 'Use “Binangonan”' }))
    expect(proxy(container).value).toBe('Binangonan')
  })

  it('the live region is the same element before and after the list degrades, so assistive tech announces the text', async () => {
    const { rerender } = render(<ManagedCombobox ariaLabel="City" options={opts} allowFreeText />)
    open()
    const region = screen.getByRole('status')
    expect(region.textContent).toBe('')
    rerender(<ManagedCombobox ariaLabel="City" options={opts} allowFreeText degraded />)
    await waitFor(() => expect(region.textContent).toBe(NOTICE_FREE))
    expect(screen.getByRole('status')).toBe(region)
  })

  it('no notice when the list loaded', () => {
    render(<ManagedCombobox ariaLabel="City" options={opts} allowFreeText />)
    open()
    expect(screen.getByRole('status').textContent).toBe('') // the region is there, with nothing to announce
  })
})
