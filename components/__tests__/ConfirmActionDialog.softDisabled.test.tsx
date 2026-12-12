import { afterEach, describe, expect, it, vi } from 'vitest'
import { use, type ComponentType } from 'react'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import ConfirmActionDialog from '@/components/ConfirmActionDialog'
import { deferred, dialog, dialogBtn } from '@/__tests__/helpers/confirm-dialog'

// While `state.gate` is set the inner suspends, standing in for a slow chunk fetch, so the LazyDialog loading shell is on screen.
const state = vi.hoisted(() => ({ gate: null as null | Promise<void> }))
vi.mock('@/components/ConfirmActionDialogInner', async () => {
  const real = await vi.importActual<typeof import('@/components/ConfirmActionDialogInner')>('@/components/ConfirmActionDialogInner')
  const Real = real.default as ComponentType<Record<string, unknown>>
  function Gated(props: Record<string, unknown>) {
    if (state.gate) use(state.gate)
    return <Real {...props} />
  }
  return { default: Gated }
})

afterEach(() => { cleanup(); vi.clearAllMocks(); state.gate = null })

// `softDisabled`: the buttons look disabled and refuse activation / Escape but stay focusable, so Radix lands focus on Cancel
// at mount (a `disabled` Cancel takes no focus and the modal loses the keyboard). Off by default: every other caller is unchanged.
function setup(softDisabled?: boolean, ignoreKeyRepeat?: boolean) {
  const onConfirm = vi.fn()
  const onOpenChange = vi.fn()
  render(
    <ConfirmActionDialog
      open onOpenChange={onOpenChange} title="Sure?" description="d" confirmLabel="Do it" onConfirm={onConfirm}
      softDisabled={softDisabled} ignoreKeyRepeat={ignoreKeyRepeat}
    />,
  )
  return { onConfirm, onOpenChange }
}

describe('ConfirmActionDialog softDisabled', () => {
  it('keeps focus on Cancel inside the dialog, marks both buttons aria-disabled (not disabled) and ignores clicks and Escape', async () => {
    const { onConfirm, onOpenChange } = setup(true)
    const dlg = await dialog()
    const cancel = await dialogBtn('Cancel')
    const confirm = await dialogBtn('Do it')
    expect(cancel).toHaveAttribute('aria-disabled', 'true')
    expect(confirm).toHaveAttribute('aria-disabled', 'true')
    expect(cancel).not.toBeDisabled()
    expect(confirm).not.toBeDisabled()
    expect(document.activeElement).toBe(cancel)
    expect(dlg).toContainElement(document.activeElement as HTMLElement)
    fireEvent.click(confirm)
    fireEvent.click(cancel)
    fireEvent.keyDown(cancel, { key: 'Escape' })
    expect(onConfirm).not.toHaveBeenCalled()
    expect(onOpenChange).not.toHaveBeenCalled()
  })

  it('R5-F1: the loading shell (Cancel and Escape) does not dismiss while softDisabled, and the real dialog still loads', async () => {
    const gate = deferred<void>()
    state.gate = gate.promise
    const { onOpenChange } = setup(true)
    const shell = screen.getByRole('alertdialog')
    expect(shell).toHaveAttribute('aria-busy', 'true')
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Escape' })
    expect(onOpenChange).not.toHaveBeenCalled()
    expect(screen.getByRole('alertdialog')).toHaveAttribute('aria-busy', 'true')
    await act(async () => { gate.resolve() })
    expect(await dialog()).toHaveTextContent('Sure?')
  })

  // The shell's own window-level Escape listener is not Radix's, so it needs its own repeat guard (opt-in, like the inner's).
  it('ignoreKeyRepeat: the loading shell ignores a held (repeat) Escape and a fresh Escape dismisses it; without the prop a repeat still dismisses', async () => {
    const gate = deferred<void>()
    state.gate = gate.promise
    const { onOpenChange } = setup(false, true)
    expect(screen.getByRole('alertdialog')).toHaveAttribute('aria-busy', 'true')
    fireEvent.keyDown(window, { key: 'Escape', repeat: true })
    expect(onOpenChange).not.toHaveBeenCalled()
    fireEvent.keyDown(window, { key: 'Escape' })
    expect(onOpenChange).toHaveBeenCalledWith(false)
    cleanup()
    const off = setup(false)
    fireEvent.keyDown(window, { key: 'Escape', repeat: true })
    expect(off.onOpenChange).toHaveBeenCalledWith(false)
  })

  it('default (off): no aria-disabled, Confirm and Cancel work exactly as before', async () => {
    const { onConfirm, onOpenChange } = setup()
    const cancel = await dialogBtn('Cancel')
    const confirm = await dialogBtn('Do it')
    expect(cancel).not.toHaveAttribute('aria-disabled')
    expect(confirm).not.toHaveAttribute('aria-disabled')
    fireEvent.click(confirm)
    expect(onConfirm).toHaveBeenCalledTimes(1)
    fireEvent.click(cancel)
    expect(onOpenChange).toHaveBeenCalledWith(false)
  })
})
