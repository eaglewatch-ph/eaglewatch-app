// ConfirmActionDialog is a thin lazy wrapper: the Radix body lives in
// ConfirmActionDialogInner and is fetched on first open. These tests hold that
// body back with a gate (the mocked inner suspends until released) to observe the
// loading shell, and prove focus comes back to the button that opened the dialog.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { use, useState, type ComponentType } from 'react'
import { Dialog } from 'radix-ui'
import userEvent from '@testing-library/user-event'
import {
  DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import ConfirmActionDialog from '@/components/ConfirmActionDialog'
import KeyboardShortcutLayer from '@/components/admin/queue-page/KeyboardShortcutLayer'
import { dialog, dialogBtn, deferred } from '@/__tests__/helpers/confirm-dialog'

const state = vi.hoisted(() => ({
  // How many times the inner MODULE has been evaluated (= its chunk fetched).
  evaluated: 0,
  gate: null as null | Promise<void>,
}))

vi.mock('@/components/ConfirmActionDialogInner', async () => {
  state.evaluated += 1
  const real = await vi.importActual<typeof import('@/components/ConfirmActionDialogInner')>(
    '@/components/ConfirmActionDialogInner',
  )
  const Real = real.default as ComponentType<Record<string, unknown>>
  // Suspends while the gate is closed, standing in for a slow chunk fetch.
  function Gated(props: Record<string, unknown>) {
    if (state.gate) use(state.gate)
    return <Real {...props} />
  }
  return { default: Gated }
})

const offsetDesc = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'offsetParent')

function Host({ onConfirm = () => {}, pending = false }: { onConfirm?: () => void; pending?: boolean }) {
  const [open, setOpen] = useState(false)
  return (
    <>
      <button onClick={() => setOpen(true)}>Open confirm</button>
      <ConfirmActionDialog
        open={open}
        onOpenChange={setOpen}
        title="Delete this thing?"
        description="This cannot be undone."
        confirmLabel="Delete"
        pending={pending}
        onConfirm={() => { onConfirm(); setOpen(false) }}
      />
    </>
  )
}
// A confirm opened from inside an OUTER Radix modal (the common real case).
function Nested({ onOuterOpenChange }: { onOuterOpenChange: (open: boolean) => void }) {
  const [outerOpen, setOuterOpen] = useState(true)
  return (
    <Dialog.Root open={outerOpen} onOpenChange={(o) => { onOuterOpenChange(o); setOuterOpen(o) }}>
      <Dialog.Portal>
        <Dialog.Overlay />
        <Dialog.Content aria-describedby={undefined}>
          <Dialog.Title>Outer dialog</Dialog.Title>
          <Host />
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  )
}
const opener = () => screen.getByRole('button', { name: 'Open confirm' })
const openIt = () => { opener().focus(); fireEvent.click(opener()) }

beforeEach(() => {
  state.gate = null
  Object.defineProperty(HTMLElement.prototype, 'offsetParent', { configurable: true, get() { return document.body } })
  vi.spyOn(Element.prototype, 'getClientRects').mockImplementation(() => [{}] as unknown as DOMRectList)
})
afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  if (offsetDesc) Object.defineProperty(HTMLElement.prototype, 'offsetParent', offsetDesc)
})

describe('ConfirmActionDialog (lazy wrapper)', () => {
  // Keep this FIRST: the inner module is evaluated once per file, so the count is
  // only meaningful before any test has opened a dialog.
  it('renders nothing and never fetches the inner while it has never been opened', () => {
    render(<Host />)
    expect(screen.queryByRole('alertdialog')).toBeNull()
    expect(state.evaluated).toBe(0)
  })

  it('fetches the inner on first open and shows the real dialog', async () => {
    render(<Host />)
    openIt()
    expect(await dialog()).toHaveTextContent('Delete this thing?')
    expect(state.evaluated).toBe(1)
  })

  it('while the body loads, the shell blocks list shortcuts like a real dialog', async () => {
    const gate = deferred<void>()
    state.gate = gate.promise
    const acted = vi.fn()
    render(
      <>
        <KeyboardShortcutLayer
          enabled rowIds={['r1']} focusedRowId="r1" onFocusRow={acted} onApprove={acted} onFlag={acted}
          onCancel={acted} onFocusSearch={acted} onToggleSelect={acted}
        />
        <Host />
      </>,
    )
    openIt()
    const shell = screen.getByRole('alertdialog')
    expect(shell).toHaveAttribute('aria-busy', 'true')
    expect(shell).toHaveAccessibleName('Delete this thing?')
    for (const key of ['a', 'f', 'c', 'x', 'j', 'k', '/']) fireEvent.keyDown(document.activeElement ?? document.body, { key })
    expect(acted).not.toHaveBeenCalled()

    await act(async () => { gate.resolve() })
    expect(await dialog()).toHaveTextContent('Delete this thing?')
    for (const key of ['a', 'f', 'c', 'x', 'j', 'k', '/']) fireEvent.keyDown(document.body, { key })
    expect(acted).not.toHaveBeenCalled()
  })

  it('Escape on the loading shell closes it (onOpenChange false) and the dialog then loads closed', async () => {
    const gate = deferred<void>()
    state.gate = gate.promise
    render(<Host />)
    openIt()
    fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Escape' })
    expect(screen.queryByRole('alertdialog')).toBeNull()
    expect(document.activeElement).toBe(opener())
    await act(async () => { gate.resolve() })
    expect(screen.queryByRole('alertdialog')).toBeNull()
  })

  it('Escape on the loading shell is ignored while pending, like the real dialog', () => {
    const gate = deferred<void>()
    state.gate = gate.promise
    render(<Host pending />)
    openIt()
    fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Escape' })
    expect(screen.getByRole('alertdialog')).toHaveAttribute('aria-busy', 'true')
  })

  it('returns focus to the opener after Cancel', async () => {
    render(<Host />)
    openIt()
    fireEvent.click(await dialogBtn('Cancel'))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    await waitFor(() => expect(document.activeElement).toBe(opener()))
  })

  it('returns focus to the opener after confirm-then-close', async () => {
    const onConfirm = vi.fn()
    render(<Host onConfirm={onConfirm} />)
    openIt()
    fireEvent.click(await dialogBtn('Delete'))
    expect(onConfirm).toHaveBeenCalledTimes(1)
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    await waitFor(() => expect(document.activeElement).toBe(opener()))
  })

  it('reopening after the first load is instant (no second fetch, no shell)', async () => {
    render(<Host />)
    openIt()
    fireEvent.click(await dialogBtn('Cancel'))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    fireEvent.click(opener())
    expect(screen.getByRole('alertdialog')).not.toHaveAttribute('aria-busy', 'true')
    expect(state.evaluated).toBe(1)
  })

  describe('opened from inside an outer Radix modal, while the body loads', () => {
    const tick = () => act(async () => { await new Promise((r) => setTimeout(r, 10)) })

    it('Escape closes only the loading shell; the next Escape closes the outer dialog', async () => {
      const gate = deferred<void>()
      state.gate = gate.promise
      const outerChange = vi.fn()
      render(<Nested onOuterOpenChange={outerChange} />)
      await tick() // Radix registers its outside-pointer listener on a timer
      openIt()
      expect(screen.getByRole('alertdialog')).toHaveAttribute('aria-busy', 'true')

      // Radix's own listener is document-capture; the shell must stop the key before it.
      const documentSaw = vi.fn()
      document.addEventListener('keydown', documentSaw, true)
      fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Escape' })
      document.removeEventListener('keydown', documentSaw, true)
      expect(documentSaw).not.toHaveBeenCalled()
      expect(screen.queryByRole('alertdialog')).toBeNull()
      expect(outerChange).not.toHaveBeenCalled()
      expect(screen.getByText('Outer dialog')).toBeInTheDocument()
      expect(document.activeElement).toBe(opener())

      fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Escape' })
      expect(outerChange).toHaveBeenCalledWith(false)
    })

    it('keeps focus and clicks on the shell from dismissing or stealing from the outer dialog', async () => {
      const gate = deferred<void>()
      state.gate = gate.promise
      const outerChange = vi.fn()
      render(<Nested onOuterOpenChange={outerChange} />)
      await tick()
      openIt()
      const shell = screen.getByRole('alertdialog')
      await tick()
      expect(shell.contains(document.activeElement)).toBe(true) // outer focus trap did not pull it back
      fireEvent.pointerDown(shell)
      fireEvent.pointerDown(shell.parentElement!)
      expect(outerChange).not.toHaveBeenCalled()
      expect(screen.getByText('Outer dialog')).toBeInTheDocument()
    })

    it('the confirm then loads and opens over the outer dialog', async () => {
      const gate = deferred<void>()
      state.gate = gate.promise
      render(<Nested onOuterOpenChange={() => {}} />)
      await tick()
      openIt()
      await act(async () => { gate.resolve() })
      expect(await dialog()).toHaveTextContent('Delete this thing?')
    })
  })

  describe('opened from a Radix dropdown item (IdofRowActions / DetachmentRowActions shape)', () => {
    function MenuHost() {
      const [open, setOpen] = useState(false)
      return (
        <>
          <DropdownMenu>
            <DropdownMenuTrigger asChild><button type="button">More actions</button></DropdownMenuTrigger>
            <DropdownMenuContent>
              <DropdownMenuItem onSelect={() => setOpen(true)}>Delete</DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
          <ConfirmActionDialog
            open={open} onOpenChange={setOpen} title="Delete row?" description="This cannot be undone."
            confirmLabel="Delete" onConfirm={() => setOpen(false)}
          />
        </>
      )
    }

    it('the menu\'s delayed close-autofocus cannot pull focus out of the loading shell, so Enter cannot reach the trigger', async () => {
      const gate = deferred<void>()
      state.gate = gate.promise
      const user = userEvent.setup()
      render(<MenuHost />)
      const trigger = screen.getByRole('button', { name: 'More actions' })
      await user.click(trigger)
      await user.click(await screen.findByRole('menuitem', { name: 'Delete' }))
      const shell = screen.getByRole('alertdialog')
      expect(shell).toHaveAttribute('aria-busy', 'true')
      // Radix focuses the trigger from a timer after the menu unmounts.
      await act(async () => { await new Promise((r) => setTimeout(r, 50)) })
      expect(shell.contains(document.activeElement)).toBe(true)

      await user.keyboard('{Enter}')
      expect(trigger).toHaveAttribute('aria-expanded', 'false')
      expect(screen.queryByRole('menu')).toBeNull()

      await act(async () => { gate.resolve() })
      expect(await dialog()).toHaveTextContent('Delete row?')
    })
  })
})
