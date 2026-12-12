// Task 14a (PR 2 deferred minors): the Loading… row, and closing the popover when keyboard focus tabs away.
import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest'
import { render, screen, cleanup, fireEvent, within, act, waitFor } from '@testing-library/react'
import ManagedCombobox from '@/components/ManagedCombobox'

vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn(), info: vi.fn() } }))
// Transparent wrapper: lets the parked-focus tests see that the document focusin listener reached its Tab-away branch.
const abandonSpy = vi.hoisted(() => vi.fn())
vi.mock('@/components/managed-combobox/useFocusSettle', async (importOriginal) => {
  const real = await importOriginal<typeof import('@/components/managed-combobox/useFocusSettle')>()
  return {
    ...real,
    useFocusSettle: (args: Parameters<typeof real.useFocusSettle>[0]) => {
      const r = real.useFocusSettle(args)
      return { ...r, abandonFocus: () => { abandonSpy(); r.abandonFocus() } }
    },
  }
})
afterEach(cleanup)
beforeEach(() => vi.clearAllMocks())

const opts = [
  { id: '1', label: 'Makati', count: 44 },
  { id: '4', label: 'Cainta', count: 0 },
]
const trigger = () => screen.getByRole('button', { name: 'City' })
const open = () => { fireEvent.click(trigger()); return screen.getByRole('combobox') }
const isClosed = () => expect(screen.queryByRole('combobox')).toBeNull()

describe('Minor 2: a loading list shows a Loading… row, not “No matches.” / “Use x”', () => {
  it('shows Loading… and no “No matches.” while the list is on its way', () => {
    render(<ManagedCombobox ariaLabel="City" options={[]} loading />)
    open()
    expect(within(screen.getByRole('listbox')).getByText('Loading…')).toBeTruthy()
    expect(screen.queryByText('No matches.')).toBeNull()
  })

  it('Loading… is announced through the always-mounted status line, outside the listbox (final review)', async () => {
    render(<ManagedCombobox ariaLabel="City" options={[]} loading />)
    open()
    // Filled one commit after the popover opened, like the degraded notice: a live region inserted with its text is not read.
    await waitFor(() => expect(screen.getByRole('status').textContent).toBe('Loading…'))
    expect(screen.getByRole('status').closest('[role="listbox"]')).toBeNull()
    expect(screen.getAllByRole('status')).toHaveLength(1)
  })

  it('a typed value gets no “Use x” row while loading (the list may hold it)', () => {
    render(<ManagedCombobox ariaLabel="City" options={[]} loading allowFreeText />)
    fireEvent.change(open(), { target: { value: 'Pasig' } })
    expect(screen.queryByRole('option', { name: /Use “Pasig”/ })).toBeNull()
    expect(screen.queryByText('No matches.')).toBeNull()
  })

  it('nor an “Add x” row while loading', () => {
    render(<ManagedCombobox ariaLabel="City" options={[]} loading canAdd onCreate={vi.fn()} />)
    fireEvent.change(open(), { target: { value: 'Pasig' } })
    expect(screen.queryByRole('option', { name: /Add “Pasig”/ })).toBeNull()
  })

  it('when the list arrives the row goes and the normal states return', () => {
    const { rerender } = render(<ManagedCombobox ariaLabel="City" options={[]} loading allowFreeText />)
    fireEvent.change(open(), { target: { value: 'Pasig' } })
    rerender(<ManagedCombobox ariaLabel="City" options={opts} loading={false} allowFreeText />)
    expect(screen.queryByText('Loading…')).toBeNull()
    expect(screen.getByRole('option', { name: /Use “Pasig”/ })).toBeTruthy()
  })

  it('a list that is not loading and has no match still says “No matches.”', () => {
    render(<ManagedCombobox ariaLabel="City" options={opts} />)
    fireEvent.change(open(), { target: { value: 'zzz' } })
    expect(screen.getByText('No matches.')).toBeTruthy()
    expect(screen.queryByText('Loading…')).toBeNull()
  })
})

describe('Minor 3 (rev2-J/S): Tab-away closes the popover; only a real element outside counts', () => {
  const withNeighbour = (extra: Record<string, unknown> = {}) =>
    render(<div><ManagedCombobox ariaLabel="City" options={opts} {...extra} /><input aria-label="Next field" /></div>)

  it('focus moving to an input outside closes the popover and stays on that input', async () => {
    withNeighbour()
    const search = open()
    await act(async () => { search.focus() })
    const next = screen.getByLabelText('Next field')
    await act(async () => { next.focus() }) // keyboard Tab: focusout from the search box with relatedTarget = the next field
    isClosed()
    expect(document.activeElement).toBe(next) // focus is NOT pulled back to the trigger
  })

  it('focusout with relatedTarget null (Safari tap on a button, window blur) does NOT close', () => {
    withNeighbour()
    const search = open()
    fireEvent.focusOut(search, { relatedTarget: null })
    expect(screen.getByRole('combobox')).toBeTruthy()
  })

  it('focus moving between controls inside the picker does not close it', async () => {
    withNeighbour({ canManage: true, onRename: vi.fn() })
    const search = open()
    await act(async () => { search.focus() })
    await act(async () => { screen.getByRole('button', { name: 'Rename Makati' }).focus() })
    expect(screen.getByRole('combobox')).toBeTruthy()
    await act(async () => { trigger().focus() })
    expect(screen.getByRole('combobox')).toBeTruthy()
  })

  it('Tab out of an open rename editor cancels the edit and closes, focus stays outside', async () => {
    withNeighbour({ canManage: true, onRename: vi.fn() })
    open()
    fireEvent.click(screen.getByRole('button', { name: 'Rename Makati' }))
    const edit = screen.getByRole('textbox', { name: 'New name for Makati' })
    fireEvent.change(edit, { target: { value: 'Makati City' } })
    await act(async () => { edit.focus() })
    const next = screen.getByLabelText('Next field')
    await act(async () => { next.focus() })
    isClosed()
    expect(document.activeElement).toBe(next)
    open() // reopening shows the untouched list: the half-typed rename is gone
    expect(screen.queryByRole('textbox', { name: /New name for/ })).toBeNull()
    expect(screen.getByRole('option', { name: /Makati/ })).toBeTruthy()
  })

  it('Escape in the editor is unchanged: cancels the edit, focus to the search box, menu stays open', () => {
    withNeighbour({ canManage: true, onRename: vi.fn() })
    open()
    fireEvent.click(screen.getByRole('button', { name: 'Rename Makati' }))
    const edit = screen.getByRole('textbox', { name: 'New name for Makati' })
    edit.focus()
    fireEvent.keyDown(edit, { key: 'Escape' })
    expect(screen.queryByRole('textbox', { name: /New name for/ })).toBeNull()
    expect(screen.getByRole('combobox')).toBeTruthy()
    expect(document.activeElement).toBe(screen.getByRole('combobox'))
  })

  it('clicking a row still selects it (mousedown + focus on the row never reads as tabbing away)', () => {
    const onChange = vi.fn()
    withNeighbour({ onChange })
    open().focus()
    const row = screen.getByRole('option', { name: /Cainta/ })
    fireEvent.mouseDown(row)
    ;(row.querySelector('button') ?? row).focus()
    fireEvent.click(row)
    expect(onChange).toHaveBeenCalledWith('Cainta', expect.objectContaining({ id: '4' }))
    isClosed()
  })

  it('Tab-away while a rename is still running: when the write ends, focus stays on the field tabbed to', async () => {
    let finish!: (v: unknown) => void
    const onRename = vi.fn().mockReturnValue(new Promise((r) => { finish = r }))
    withNeighbour({ canManage: true, onRename })
    open()
    fireEvent.click(screen.getByRole('button', { name: 'Rename Cainta' }))
    const edit = screen.getByRole('textbox', { name: 'New name for Cainta' })
    fireEvent.change(edit, { target: { value: 'Cainta, Rizal' } })
    fireEvent.keyDown(edit, { key: 'Enter' })
    await waitFor(() => expect(onRename).toHaveBeenCalled())
    const next = screen.getByLabelText('Next field')
    await act(async () => { next.focus() })
    isClosed()
    await act(async () => { finish({ ok: true, option: { id: '4', label: 'Cainta, Rizal' }, merged: false, from: 'Cainta', affected: 0, changeId: null }) })
    await waitFor(() => expect((trigger() as HTMLButtonElement).disabled).toBe(false))
    expect(document.activeElement).toBe(next)
  })

  it('a pending confirm dialog survives the already-closed menu when focus moves around', async () => {
    const onDelete = vi.fn()
    withNeighbour({ canManage: true, onDelete })
    open()
    fireEvent.click(screen.getByRole('button', { name: 'Delete Cainta' }))
    const dlg = await screen.findByRole('alertdialog')
    isClosed() // the menu closed before the dialog opened
    const inside = within(dlg).getAllByRole('button')[0]
    inside.focus()
    fireEvent.focusOut(inside, { relatedTarget: screen.getByLabelText('Next field') })
    expect(screen.getByRole('alertdialog')).toBeTruthy()
    expect(within(screen.getByRole('alertdialog')).getByText(/Cainta/)).toBeTruthy()
  })
})

// Task 15d F1 (WebKit): a mouse press on a <button> does not focus it, so focus lands on the nearest focusable
// ANCESTOR (main[tabindex=-1]) — a real Node outside the picker. That is not a keyboard Tab-away.
describe('15d F1: a press inside the picker, or focus moving to an ancestor container, is not Tab-away', () => {
  it('focusout whose relatedTarget is an ancestor (tabindex=-1) of the picker does NOT close', () => {
    render(
      <main tabIndex={-1} data-testid="main">
        <ManagedCombobox ariaLabel="City" options={opts} />
        <input aria-label="Next field" />
      </main>,
    )
    const search = open()
    fireEvent.focusOut(search, { relatedTarget: screen.getByTestId('main') })
    expect(screen.getByRole('combobox')).toBeTruthy()
  })

  it('pointerdown on a row, then focusout to an outside element: stays open and the click selects', () => {
    const onChange = vi.fn()
    render(<div><ManagedCombobox ariaLabel="City" options={opts} onChange={onChange} /><input aria-label="Next field" /></div>)
    const search = open()
    const row = screen.getByRole('option', { name: /Cainta/ })
    fireEvent.pointerDown(row)
    fireEvent.focusOut(search, { relatedTarget: screen.getByLabelText('Next field') }) // WebKit mousedown focus shift
    expect(screen.getByRole('combobox')).toBeTruthy()
    fireEvent.pointerUp(row)
    fireEvent.click(row)
    expect(onChange).toHaveBeenCalledWith('Cainta', expect.objectContaining({ id: '4' }))
    isClosed()
  })

  it('a key press ends the press at once: pointerdown, then Tab to an outside input closes without waiting out the grace', () => {
    render(<div><ManagedCombobox ariaLabel="City" options={opts} /><input aria-label="Next field" /></div>)
    const search = open()
    fireEvent.pointerDown(screen.getByRole('option', { name: /Cainta/ }))
    fireEvent.pointerUp(screen.getByRole('option', { name: /Cainta/ }))
    fireEvent.keyDown(search, { key: 'Tab' })
    fireEvent.focusOut(search, { relatedTarget: screen.getByLabelText('Next field') })
    isClosed()
  })

  it('the press guard is short-lived: after the press ends, a Tab to an outside input closes again', async () => {
    vi.useFakeTimers()
    try {
      render(<div><ManagedCombobox ariaLabel="City" options={opts} /><input aria-label="Next field" /></div>)
      const search = open()
      const row = screen.getByRole('option', { name: /Cainta/ })
      fireEvent.pointerDown(row)
      fireEvent.pointerUp(row)
      await act(async () => { vi.advanceTimersByTime(1000) })
      fireEvent.focusOut(search, { relatedTarget: screen.getByLabelText('Next field') })
      isClosed()
    } finally {
      vi.useRealTimers()
    }
  })
})

// Task 15d F2: native validation / reportValidity() focus the aria-hidden proxy; keyboard and screen-reader
// users must end on the visible trigger, with a visible, announced "required" message.
describe('15d F2: required picker — proxy forwards focus and shows an inline message', () => {
  const required = (extra: Record<string, unknown> = {}) =>
    render(<form><ManagedCombobox ariaLabel="City" name="city" required noun="city" options={opts} {...extra} /></form>)
  const proxy = () => document.querySelector('input[name="city"]') as HTMLInputElement
  const MSG = 'Please choose a city.'

  it('shows no message before an invalid event', () => {
    required()
    expect(screen.queryByText(MSG)).toBeNull()
    expect(trigger().getAttribute('aria-invalid')).toBeNull()
    expect(trigger().getAttribute('aria-describedby')).toBeNull()
  })

  it('an invalid event on the proxy shows the message and wires aria-invalid + aria-describedby', () => {
    required()
    fireEvent.invalid(proxy())
    const msg = screen.getByText(MSG)
    expect(msg.id).not.toBe('')
    expect(trigger().getAttribute('aria-invalid')).toBe('true')
    expect(trigger().getAttribute('aria-describedby')).toBe(msg.id)
  })

  it('focusing the proxy moves focus to the visible trigger', async () => {
    required()
    await act(async () => { proxy().focus() })
    expect(document.activeElement).toBe(trigger())
  })

  it('picking a value clears the message and the aria attributes', () => {
    required()
    fireEvent.invalid(proxy())
    expect(screen.getByText(MSG)).toBeTruthy()
    fireEvent.click(trigger())
    fireEvent.click(screen.getByRole('option', { name: /Makati/ }))
    expect(screen.queryByText(MSG)).toBeNull()
    expect(trigger().getAttribute('aria-invalid')).toBeNull()
    expect(trigger().getAttribute('aria-describedby')).toBeNull()
  })

  it('a real form reportValidity() (the submit path) fires invalid on the empty required proxy and shows the message', async () => {
    required()
    const form = document.querySelector('form') as HTMLFormElement
    let valid = true
    await act(async () => { valid = form.reportValidity() }) // jsdom fires invalid on the proxy (it does not run the focusing steps)
    expect(valid).toBe(false)
    expect(screen.getByText(MSG)).toBeTruthy()
  })

  it('without a noun the message still reads naturally', () => {
    required({ noun: undefined })
    fireEvent.invalid(proxy())
    expect(screen.getByText('Please choose a value.')).toBeTruthy()
  })

  it('the message is announced (role="alert", like the other inline form errors)', () => {
    required()
    fireEvent.invalid(proxy())
    expect(screen.getByRole('alert').textContent).toBe(MSG)
  })

  // Review 15d M1: the flag must not outlive a value set by the parent — a later reset to '' is not a new invalid.
  it('a value set by the parent after an invalid event clears it: a later reset to empty shows no stale message', () => {
    const view = (value: string) => <form><ManagedCombobox ariaLabel="City" name="city" required noun="city" options={opts} value={value} /></form>
    const { rerender } = render(view(''))
    fireEvent.invalid(proxy())
    expect(screen.getByText(MSG)).toBeTruthy()
    rerender(view(opts[0].label))
    rerender(view(''))
    expect(screen.queryByText(MSG)).toBeNull()
    expect(trigger().getAttribute('aria-invalid')).toBeNull()
  })

  it('a picker that stops being required drops the message', () => {
    const view = (req: boolean) => <form><ManagedCombobox ariaLabel="City" name="city" required={req} noun="city" options={opts} /></form>
    const { rerender } = render(view(true))
    fireEvent.invalid(proxy())
    rerender(view(false))
    expect(screen.queryByText(MSG)).toBeNull()
    rerender(view(true))
    expect(screen.queryByText(MSG)).toBeNull()
  })
})

// Final review M1: WebKit parks focus on an ANCESTOR after a press on non-focusable popover content (F1 keeps the menu
// open for that). From there the wrapper's own Escape / Tab-away never fire, so the document watches while open.
describe('focus parked on an ancestor: Escape and a move to a real outside field still close the menu', () => {
  const parked = async () => {
    render(
      <main tabIndex={-1} data-testid="main">
        <ManagedCombobox ariaLabel="City" options={opts} />
        <input aria-label="Next field" />
      </main>,
    )
    const search = open()
    const main = screen.getByTestId('main')
    await act(async () => { main.focus() })
    fireEvent.focusOut(search, { relatedTarget: main })
    expect(screen.getByRole('combobox')).toBeTruthy() // F1: still open
    return main
  }

  it('Escape with focus on the ancestor closes the menu and puts focus back on the trigger', async () => {
    const main = await parked()
    fireEvent.keyDown(main, { key: 'Escape' })
    isClosed()
    expect(document.activeElement).toBe(trigger())
  })

  it('focus then moving to a real field outside closes the menu and leaves focus there', async () => {
    await parked()
    const next = screen.getByLabelText('Next field')
    await act(async () => { next.focus() })
    isClosed()
    expect(document.activeElement).toBe(next)
  })

  it('a key press on the ancestor ends the pointer-press guard, so a fast Tab out right after the press still closes', async () => {
    await parked()
    fireEvent.pointerDown(screen.getByRole('combobox')) // the WebKit press that parked focus; no release yet (grace window)
    const main = screen.getByTestId('main')
    fireEvent.keyDown(main, { key: 'Tab' })
    const next = screen.getByLabelText('Next field')
    await act(async () => { next.focus() })
    isClosed()
    expect(document.activeElement).toBe(next)
  })

  it('other keys on the ancestor change nothing (control)', async () => {
    const main = await parked()
    fireEvent.keyDown(main, { key: 'a' })
    expect(screen.getByRole('combobox')).toBeTruthy()
  })

  it('a pointer press inside the picker holds the menu open when focus lands on a real field outside (press guard)', async () => {
    await parked()
    fireEvent.pointerDown(screen.getByRole('combobox')) // press started inside; not released yet
    const next = screen.getByLabelText('Next field')
    await act(async () => { next.focus() })
    expect(screen.getByRole('combobox')).toBeTruthy()
    expect(abandonSpy).not.toHaveBeenCalled()
  })

  describe('the document listeners skip while a dialog is up, and are gone once the menu closes', () => {
    // The menu closes before any of its dialogs open, so the skips are a backstop for the commit in which both change.
    // Capture the registered handlers, then call them after the dialog is up (as that commit's focus move would).
    const captured = () => {
      const added = vi.spyOn(document, 'addEventListener')
      const removed = vi.spyOn(document, 'removeEventListener')
      const pick = (spy: typeof added, type: string) =>
        spy.mock.calls.filter((c) => c[0] === type).map((c) => c[1] as (e: Event) => void)
      return { added, removed, pick }
    }
    const escapeFromAncestor = (handler: (e: Event) => void, main: HTMLElement) => {
      const preventDefault = vi.fn()
      const active = vi.spyOn(Document.prototype, 'activeElement', 'get').mockReturnValue(main)
      try { handler({ key: 'Escape', preventDefault } as unknown as Event) } finally { active.mockRestore() }
      return preventDefault
    }
    const setup = (extra: Record<string, unknown>) => {
      const spies = captured()
      render(
        <main tabIndex={-1} data-testid="main">
          <ManagedCombobox ariaLabel="City" options={opts} canManage {...extra} />
          <input aria-label="Next field" />
        </main>,
      )
      open()
      const key = spies.pick(spies.added, 'keydown').at(-1)!
      const focus = spies.pick(spies.added, 'focusin').at(-1)!
      return { ...spies, key, focus, main: screen.getByTestId('main'), next: screen.getByLabelText('Next field') }
    }
    const withDialog = () => {
      const t = setup({ onDelete: vi.fn() })
      fireEvent.click(screen.getByRole('button', { name: 'Delete Cainta' }))
      return t
    }
    const withRecent = () => {
      const t = setup({ onUndo: vi.fn(), onFetchChanges: vi.fn().mockResolvedValue({ ok: true, changes: [] }) })
      fireEvent.click(screen.getByRole('button', { name: 'Recent changes' }))
      return t
    }

    it('control: with no dialog the captured handlers act (Escape from the ancestor is taken; a real outside focus is Tab-away)', () => {
      const t = setup({})
      expect(escapeFromAncestor(t.key, t.main)).toHaveBeenCalled()
      t.focus({ target: t.next } as unknown as Event)
      expect(abandonSpy).toHaveBeenCalledTimes(1)
    })

    it('a confirm dialog up: Escape is left alone and focus moving outside is not Tab-away', async () => {
      const t = withDialog()
      await screen.findByRole('alertdialog')
      expect(escapeFromAncestor(t.key, t.main)).not.toHaveBeenCalled()
      t.focus({ target: t.next } as unknown as Event)
      expect(abandonSpy).not.toHaveBeenCalled()
    })

    it('the Recent changes dialog up: Escape is left alone and focus moving outside is not Tab-away', async () => {
      const t = withRecent()
      await screen.findByRole('dialog')
      expect(escapeFromAncestor(t.key, t.main)).not.toHaveBeenCalled()
      t.focus({ target: t.next } as unknown as Event)
      expect(abandonSpy).not.toHaveBeenCalled()
    })

    it('closing the menu removes the very keydown and focusin listeners it added', async () => {
      const t = setup({})
      fireEvent.click(trigger()) // the trigger toggles the menu shut
      isClosed()
      expect(t.pick(t.removed, 'keydown')).toContain(t.key)
      expect(t.pick(t.removed, 'focusin')).toContain(t.focus)
      // and a later move to a real field outside is nothing to the picker
      await act(async () => { t.next.focus() })
      expect(abandonSpy).not.toHaveBeenCalled()
    })
  })
})

// Final review M3: a press on the trigger's own <label> used to close the menu on mousedown, then the label's click
// reopened it. The label click now toggles once, like a click on the trigger.
describe('the trigger’s own label toggles the menu once', () => {
  const withLabel = () => {
    render(
      <>
        <label htmlFor="city-picker">City</label>
        <ManagedCombobox id="city-picker" ariaLabel="City" options={opts} />
      </>,
    )
    return screen.getByText('City', { selector: 'label' })
  }
  const press = (el: Element) => { fireEvent.mouseDown(el); fireEvent.click(el) }

  it('a label click while open closes the menu (no close-and-reopen)', () => {
    const label = withLabel()
    open()
    press(label)
    isClosed()
  })

  it('a label click while closed opens it (control)', () => {
    const label = withLabel()
    press(label)
    expect(screen.getByRole('combobox')).toBeTruthy()
  })
})

// A press on the label while the trigger is busy (a write running): the disabled trigger cannot take the label's click,
// so the press used to do nothing at all. It now asks to close like Escape does mid-write: the menu closes (and the
// trigger takes focus) once the write ends.
describe('the trigger’s own label while a write is running', () => {
  it('a label press mid-write closes the menu when the write ends (like Escape), not before', async () => {
    let finish!: (v: unknown) => void
    const onRename = vi.fn().mockReturnValue(new Promise((r) => { finish = r }))
    render(
      <>
        <label htmlFor="city-picker">City</label>
        <ManagedCombobox id="city-picker" ariaLabel="City" options={opts} canManage onRename={onRename} />
      </>,
    )
    open()
    fireEvent.click(screen.getByRole('button', { name: 'Rename Cainta' }))
    fireEvent.change(screen.getByRole('textbox', { name: 'New name for Cainta' }), { target: { value: 'Cainta, Rizal' } })
    fireEvent.keyDown(screen.getByRole('textbox', { name: 'New name for Cainta' }), { key: 'Enter' })
    await waitFor(() => expect(onRename).toHaveBeenCalled())
    expect((trigger() as HTMLButtonElement).disabled).toBe(true)
    const label = screen.getByText('City', { selector: 'label' })
    fireEvent.mouseDown(label)
    fireEvent.click(label)
    expect(screen.getByRole('combobox')).toBeTruthy() // still open while the write runs
    // A refused write does not settle on its own, so only the label press can close the menu.
    await act(async () => { finish({ ok: false, error: 'No.' }) })
    await waitFor(() => expect((trigger() as HTMLButtonElement).disabled).toBe(false))
    isClosed()
    expect(document.activeElement).toBe(trigger())
  })
})
