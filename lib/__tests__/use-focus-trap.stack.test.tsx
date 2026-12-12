import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { useRef } from 'react'
import ConfirmActionDialog from '@/components/ConfirmActionDialog'
import { dialog as loadedDialog } from '@/__tests__/helpers/confirm-dialog'
import { Dialog, DialogContent, DialogDescription, DialogTitle } from '@/components/ui/dialog'
import { isTopFocusTrap, useFocusTrap } from '../use-focus-trap'

// jsdom has no layout, so offsetParent is always null and the hook's
// visibility filter would drop everything. Treat attached elements as visible.
const desc = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'offsetParent')
beforeAll(() => {
  Object.defineProperty(HTMLElement.prototype, 'offsetParent', { configurable: true, get() { return this.parentNode } })
})
afterAll(() => { if (desc) Object.defineProperty(HTMLElement.prototype, 'offsetParent', desc) })
afterEach(() => cleanup())

function Trap({ label, active, summaryLast = false }: { label: string; active: boolean; summaryLast?: boolean }) {
  const ref = useRef<HTMLDivElement>(null)
  useFocusTrap(active, ref)
  return (
    <div ref={ref} data-testid={label}>
      <button type="button">{label} first</button>
      {summaryLast
        ? <details><summary>{label} summary</summary></details>
        : <button type="button">{label} last</button>}
    </div>
  )
}

describe('useFocusTrap stack', () => {
  it('only the innermost trap handles Tab: the outer trap never moves focus', () => {
    const { rerender } = render(<><Trap label="outer" active /><Trap label="inner" active={false} /></>)
    rerender(<><Trap label="outer" active /><Trap label="inner" active /></>)
    expect(isTopFocusTrap(screen.getByTestId('inner'))).toBe(true)
    expect(isTopFocusTrap(screen.getByTestId('outer'))).toBe(false)
    // Without the stack, the outer trap's capture listener runs first and
    // bounces focus through "outer first" before the inner one corrects it.
    // The end state looks the same, so assert the outer trap never got focus.
    const outerFocus = vi.fn()
    screen.getByTestId('outer').addEventListener('focusin', outerFocus)
    screen.getByText('inner last').focus()
    fireEvent.keyDown(document.activeElement!, { key: 'Tab' })
    expect(document.activeElement).toBe(screen.getByText('inner first'))
    expect(outerFocus).not.toHaveBeenCalled()
  })

  it('an interior Tab is left to the browser even with two traps open', () => {
    const { rerender } = render(<><Trap label="outer" active /><Trap label="inner" active={false} /></>)
    rerender(<><Trap label="outer" active /><Trap label="inner" active /></>)
    screen.getByText('inner first').focus()
    // fireEvent returns false when a listener called preventDefault.
    expect(fireEvent.keyDown(document.activeElement!, { key: 'Tab' })).toBe(true)
  })

  // FAILS IF Shift+Tab from the focused container itself (tabIndex -1, e.g. after a click on the dialog heading) leaves the dialog backwards.
  it('Shift+Tab from the container itself wraps to the last control', () => {
    render(<Trap label="solo" active />)
    const box = screen.getByTestId('solo')
    box.setAttribute('tabindex', '-1')
    box.focus()
    expect(fireEvent.keyDown(box, { key: 'Tab', shiftKey: true })).toBe(false)
    expect(document.activeElement).toBe(screen.getByText('solo last'))
  })

  it('a summary counts as focusable at the wrap boundary', () => {
    render(<Trap label="solo" active summaryLast />)
    screen.getByText('solo first').focus()
    fireEvent.keyDown(document.activeElement!, { key: 'Tab', shiftKey: true })
    expect(document.activeElement).toBe(screen.getByText('solo summary'))
  })

  it('closing the inner trap makes the outer one top again', () => {
    const { rerender } = render(<><Trap label="outer" active /><Trap label="inner" active /></>)
    rerender(<><Trap label="outer" active /><Trap label="inner" active={false} /></>)
    expect(isTopFocusTrap(screen.getByTestId('outer'))).toBe(true)
  })

  it('removing a LOWER trap leaves focus in the upper one (no restore to its opener)', () => {
    const ui = (outer: boolean, inner: boolean) => (
      <><button type="button">opener</button><Trap label="outer" active={outer} /><Trap label="inner" active={inner} /></>
    )
    const { rerender } = render(ui(false, false))
    screen.getByText('opener').focus()
    rerender(ui(true, false))   // outer records "opener"
    rerender(ui(true, true))    // focus moves into inner
    expect(screen.getByTestId('inner').contains(document.activeElement)).toBe(true)
    rerender(ui(false, true))   // outer closes first (e.g. drawer on resize)
    expect(screen.getByTestId('inner').contains(document.activeElement)).toBe(true)
    expect(isTopFocusTrap(screen.getByTestId('inner'))).toBe(true)
  })
})

// A Radix layer (AlertDialog / Dialog) has its own FocusScope that pulls focus back whenever it
// strays, so "focus ends up in the right place" proves nothing about who handled Tab. These tests
// assert on what only the trap can do: a focusin on ITS container, and a preventDefault'd Tab.
describe('useFocusTrap yields to a Radix layer', () => {
  const alert = (open: boolean) => (
    <ConfirmActionDialog open={open} onOpenChange={() => {}} title="Delete?" description="d" confirmLabel="Delete" onConfirm={() => {}} />
  )

  it('(a) trap open, Radix AlertDialog opened above it: Tab from the dialog\'s last button never reaches the trap', async () => {
    const { rerender } = render(<><Trap label="trap" active />{alert(false)}</>)
    rerender(<><Trap label="trap" active />{alert(true)}</>)
    const dialog = await loadedDialog()
    const trapFocus = vi.fn()
    screen.getByTestId('trap').addEventListener('focusin', trapFocus)
    const last = within(dialog).getByRole('button', { name: 'Delete' })
    last.focus()
    expect(dialog.contains(document.activeElement)).toBe(true)
    fireEvent.keyDown(last, { key: 'Tab' })
    fireEvent.keyDown(last, { key: 'Tab', shiftKey: true })
    // Without the yield the trap sees focus outside its container, calls preventDefault and
    // focuses its own first button (focusin) — Radix then drags focus back, hiding it from a
    // "focus is in the alertdialog" assertion.
    expect(trapFocus).not.toHaveBeenCalled()
  })

  it('(a) the trap resumes once the AlertDialog has closed', async () => {
    const { rerender } = render(<><Trap label="trap" active />{alert(false)}</>)
    rerender(<><Trap label="trap" active />{alert(true)}</>)
    await loadedDialog()
    rerender(<><Trap label="trap" active />{alert(false)}</>)
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    screen.getByText('trap last').focus()
    expect(fireEvent.keyDown(document.activeElement!, { key: 'Tab' })).toBe(false)
    expect(document.activeElement).toBe(screen.getByText('trap first'))
  })

  it('(b) a hand-rolled trap INSIDE an open Radix Dialog still wraps Tab', async () => {
    render(
      <Dialog open>
        <DialogContent>
          <DialogTitle>t</DialogTitle>
          <DialogDescription>d</DialogDescription>
          <Trap label="inner" active />
          {/* After the trap, so Radix's own loop is not the one wrapping from inner's last button. */}
          <button type="button">dialog tail</button>
        </DialogContent>
      </Dialog>,
    )
    await screen.findByRole('dialog')
    const last = screen.getByText('inner last')
    last.focus()
    // fireEvent returns false when a listener called preventDefault: only the trap does here.
    expect(fireEvent.keyDown(last, { key: 'Tab' })).toBe(false)
    expect(document.activeElement).toBe(screen.getByText('inner first'))
  })

  it('(d) an open dialog-role element rendered INSIDE the trap container is part of it, not a layer above', () => {
    function Host() {
      const ref = useRef<HTMLDivElement>(null)
      useFocusTrap(true, ref)
      return (
        <div ref={ref}>
          <button type="button">host first</button>
          <div role="dialog" data-state="open"><button type="button">host last</button></div>
        </div>
      )
    }
    render(<Host />)
    screen.getByText('host last').focus()
    expect(fireEvent.keyDown(document.activeElement!, { key: 'Tab' })).toBe(false)
    expect(document.activeElement).toBe(screen.getByText('host first'))
  })

  it('(c) no Radix layer anywhere: the trap wraps last -> first and first -> last as before', () => {
    render(<Trap label="solo" active />)
    screen.getByText('solo last').focus()
    expect(fireEvent.keyDown(document.activeElement!, { key: 'Tab' })).toBe(false)
    expect(document.activeElement).toBe(screen.getByText('solo first'))
    expect(fireEvent.keyDown(document.activeElement!, { key: 'Tab', shiftKey: true })).toBe(false)
    expect(document.activeElement).toBe(screen.getByText('solo last'))
  })
})
