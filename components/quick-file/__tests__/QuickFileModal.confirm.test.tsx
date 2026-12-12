// QuickFileModal's three "you'll lose your entries" exits (close, Movement⇄Request switch,
// Change guard) used to ask through window.confirm. They now ask in an in-app alertdialog that
// renders next to the panel. The panels are stood in for by a tiny form hosted in the REAL
// FileForGuardModal (the real focus trap, Escape listener and backdrop handler); the real
// QuickFileKindToggle and QuickFileGuardPicker drive switch / change-guard. The four panel
// shells' own Escape listeners are covered in QuickFile.escape-guard.test.tsx.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { dialog, dialogBtn } from '@/__tests__/helpers/confirm-dialog'

vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh: vi.fn(), push: vi.fn() }) }))
vi.mock('../Doc201FilingCallout', () => ({ default: () => null }))

type PanelProps = {
  onClose: () => void
  onChangeGuard?: () => void
  toggle: React.ReactNode
  userId?: string
  audience?: string
  detachments?: { id: string; name: string }[]
  onSubmitted?: (r: { ok: boolean }) => void
}
function StubPanel({ label, onClose, onChangeGuard, toggle, userId, audience, detachments, onSubmitted }: PanelProps & { label: string }) {
  // The real shell: real useFocusTrap, document Escape listener and backdrop onMouseDown.
  return (
    <FileForGuardModal open onClose={onClose} title={label}>
      <div className="p-4" data-testid={`panel-${label}`} data-user-id={userId} data-audience={audience}
        data-detachments={(detachments ?? []).map((d) => d.id).join(',')}>
        {toggle}
        <input aria-label={`${label} notes`} />
        {onChangeGuard && <button type="button" onClick={onChangeGuard}>Change guard</button>}
        <button type="button" onClick={() => onSubmitted?.({ ok: true })}>Submit form</button>
        <button type="button" onClick={onClose}>Cancel form</button>
      </div>
    </FileForGuardModal>
  )
}
vi.mock('../MovementPanel', () => ({ default: (p: PanelProps) => <StubPanel label="Movement form" {...p} /> }))
vi.mock('../RequestPanel', () => ({ default: (p: PanelProps) => <StubPanel label="Request form" {...p} /> }))

import FileForGuardModal from '@/components/deployment/FileForGuardModal'
import QuickFileModal from '../QuickFileModal'
import type { QuickFileRequestInput } from '../types'

// jsdom has no layout: make attached elements count as visible so the trap/Radix see focusables.
const desc = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'offsetParent')
beforeAll(() => {
  Object.defineProperty(HTMLElement.prototype, 'offsetParent', { configurable: true, get() { return this.parentNode } })
})
afterAll(() => { if (desc) Object.defineProperty(HTMLElement.prototype, 'offsetParent', desc) })

const guard = {
  id: 'g1', full_name: 'Dela Cruz, Juan', guard_code: 'G-1', guard_position: 'SG', detachment_id: 'd1', photo_url: null,
} as never
const fixed = (over: Partial<QuickFileRequestInput> = {}): QuickFileRequestInput =>
  ({ kind: 'movement', audience: 'admin', scope: { mode: 'admin' }, guard, ...over })
const picking = (): QuickFileRequestInput => ({
  kind: 'movement', audience: 'admin',
  scope: { mode: 'scoped', detachmentIds: ['d1'], guards: [guard] },
})

const onClose = vi.fn()
const renderModal = (req: QuickFileRequestInput) => render(<QuickFileModal userId="u1" req={req} onClose={onClose} />)
const type = (label: string, value = 'typed') =>
  fireEvent.change(screen.getByLabelText(label), { target: { value } })
const cancelForm = () => fireEvent.click(screen.getByRole('button', { name: 'Cancel form' }))
const tab = (name: 'Movement' | 'Request') => screen.getByRole('tab', { name })
const noDialog = () => expect(screen.queryByRole('alertdialog')).toBeNull()
const gone = () => waitFor(noDialog)

beforeEach(() => { window.confirm = vi.fn(() => true) })
afterEach(() => { cleanup(); vi.clearAllMocks() })

describe('QuickFileModal discard guard', () => {
  it('a clean close runs straight through: no dialog, no window.confirm', () => {
    renderModal(fixed())
    cancelForm()
    expect(onClose).toHaveBeenCalledTimes(1)
    noDialog()
    expect(window.confirm).not.toHaveBeenCalled()
  })

  it('a dirty close opens an in-app alertdialog (never window.confirm) and does not close yet', async () => {
    renderModal(fixed())
    type('Movement form notes')
    cancelForm()
    const d = await dialog()
    expect(d).toHaveTextContent('Discard your entries and close?')
    expect(d).toHaveTextContent('Your entries on this form will be lost.')
    expect(within(d).getByRole('button', { name: 'Discard' })).toBeInTheDocument()
    expect(window.confirm).not.toHaveBeenCalled()
    expect(onClose).not.toHaveBeenCalled()
  })

  it('Cancel keeps the entries and the modal, and the form is still dirty afterwards', async () => {
    renderModal(fixed())
    type('Movement form notes', 'half-typed')
    cancelForm()
    fireEvent.click(await dialogBtn('Cancel'))
    await gone()
    expect(onClose).not.toHaveBeenCalled()
    expect(screen.getByLabelText('Movement form notes')).toHaveValue('half-typed')
    cancelForm() // Cancel never reset the dirty flag → asks again
    expect(await dialog()).toHaveTextContent('Discard your entries and close?')
  })

  it('Discard closes the modal once', async () => {
    renderModal(fixed())
    type('Movement form notes')
    cancelForm()
    fireEvent.click(await dialogBtn('Discard'))
    await gone()
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it('backdrop click on a dirty form routes to the discard prompt, not straight to onClose', async () => {
    renderModal(fixed())
    type('Movement form notes')
    fireEvent.mouseDown(screen.getByRole('dialog').parentElement!)
    expect(await dialog()).toHaveTextContent('Discard your entries and close?')
    expect(onClose).not.toHaveBeenCalled()
  })

  it('Escape on a clean form closes the modal (control for the Escape tests below)', () => {
    renderModal(fixed())
    fireEvent.keyDown(document.body, { key: 'Escape' })
    expect(onClose).toHaveBeenCalledTimes(1)
    noDialog()
  })

  it('Escape on a dirty form opens the prompt without closing the modal', async () => {
    renderModal(fixed())
    type('Movement form notes')
    fireEvent.keyDown(document.body, { key: 'Escape' })
    expect(await dialog()).toHaveTextContent('Discard your entries and close?')
    expect(onClose).not.toHaveBeenCalled()
  })

  it('Escape INSIDE the prompt closes only the prompt: the modal stays, entries survive, the prompt does not re-open', async () => {
    renderModal(fixed())
    type('Movement form notes', 'keep me')
    cancelForm()
    await dialog()
    // Real Radix: closes in a document capture listener and preventDefault()s; FileForGuardModal's
    // bubble listener must see defaultPrevented / the open dialog and stay out of it.
    await act(async () => { fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Escape' }) })
    await gone()
    await act(async () => { await new Promise((r) => setTimeout(r, 30)) })
    noDialog() // not re-opened by the same keystroke
    expect(onClose).not.toHaveBeenCalled()
    expect(screen.getByLabelText('Movement form notes')).toHaveValue('keep me')
  })

  it('Tab from the prompt’s last button lands on its first, and the modal behind never takes focus', async () => {
    renderModal(fixed())
    type('Movement form notes')
    cancelForm()
    const d = await dialog()
    const first = within(d).getByRole('button', { name: 'Cancel' })
    const last = within(d).getByRole('button', { name: 'Discard' })
    // The modal's own trap would, if it did not yield, focus ITS first control (a focusin on its
    // container) before Radix pulls focus back — so spy on that, not just on the end state.
    const behindFocus = vi.fn()
    screen.getByRole('dialog', { hidden: true }).addEventListener('focusin', behindFocus)
    last.focus()
    fireEvent.keyDown(last, { key: 'Tab' })
    expect(document.activeElement).toBe(first)
    fireEvent.keyDown(first, { key: 'Tab', shiftKey: true })
    expect(document.activeElement).toBe(last)
    expect(d.contains(document.activeElement)).toBe(true)
    expect(behindFocus).not.toHaveBeenCalled()
  })

  describe('switching Movement ⇄ Request', () => {
    it('on a clean form switches straight away with no dialog', () => {
      renderModal(fixed())
      fireEvent.click(tab('Request'))
      expect(screen.getByTestId('panel-Request form')).toBeInTheDocument()
      noDialog()
      expect(window.confirm).not.toHaveBeenCalled()
    })

    it('clicking the already-active tab never prompts', () => {
      renderModal(fixed())
      type('Movement form notes')
      fireEvent.click(tab('Movement'))
      noDialog()
    })

    it('on a dirty form asks first and stays put until confirmed', async () => {
      renderModal(fixed())
      type('Movement form notes')
      fireEvent.click(tab('Request'))
      expect(await dialog()).toHaveTextContent('Discard your entries and switch to the Request form?')
      expect(screen.getByTestId('panel-Movement form')).toBeInTheDocument()
      expect(screen.queryByTestId('panel-Request form')).toBeNull()
    })

    it('the Movement-bound prompt names the Movement form', async () => {
      renderModal(fixed({ kind: 'request' }))
      type('Request form notes')
      fireEvent.click(tab('Movement'))
      expect(await dialog()).toHaveTextContent('Discard your entries and switch to the Movement form?')
    })

    it('Discard switches, and the fresh form is clean: closing it asks nothing', async () => {
      renderModal(fixed())
      type('Movement form notes')
      fireEvent.click(tab('Request'))
      fireEvent.click(await dialogBtn('Discard'))
      await gone()
      expect(await screen.findByTestId('panel-Request form')).toBeInTheDocument()
      cancelForm()
      expect(onClose).toHaveBeenCalledTimes(1)
      noDialog()
    })

    it('after switching, typing in the new form makes it dirty again', async () => {
      renderModal(fixed())
      type('Movement form notes')
      fireEvent.click(tab('Request'))
      fireEvent.click(await dialogBtn('Discard'))
      await gone()
      type('Request form notes')
      cancelForm()
      expect(await dialog()).toHaveTextContent('Discard your entries and close?')
      expect(onClose).not.toHaveBeenCalled()
    })

    it('Cancel stays on the current form, still dirty: closing it still asks', async () => {
      renderModal(fixed())
      type('Movement form notes')
      fireEvent.click(tab('Request'))
      fireEvent.click(await dialogBtn('Cancel'))
      await gone()
      expect(screen.getByTestId('panel-Movement form')).toBeInTheDocument()
      expect(screen.queryByTestId('panel-Request form')).toBeNull()
      cancelForm()
      expect(await dialog()).toHaveTextContent('Discard your entries and close?')
    })
  })

  describe('Change guard', () => {
    const pickGuard = async () => {
      renderModal(picking())
      fireEvent.click(await screen.findByRole('button', { name: /Dela Cruz, Juan/ }))
      await screen.findByTestId('panel-Movement form')
    }

    it('on a clean form drops back to the picker with no dialog', async () => {
      await pickGuard()
      fireEvent.click(screen.getByRole('button', { name: 'Change guard' }))
      expect(await screen.findByRole('button', { name: /Dela Cruz, Juan/ })).toBeInTheDocument()
      noDialog()
      expect(window.confirm).not.toHaveBeenCalled()
    })

    it('on a dirty form asks first; Cancel keeps the form and its entries', async () => {
      await pickGuard()
      type('Movement form notes', 'kept')
      fireEvent.click(screen.getByRole('button', { name: 'Change guard' }))
      expect(await dialog()).toHaveTextContent('Discard your entries and change guard?')
      fireEvent.click(await dialogBtn('Cancel'))
      await gone()
      expect(screen.getByLabelText('Movement form notes')).toHaveValue('kept')
    })

    it('Discard drops back to the picker, and re-picking gives a clean form', async () => {
      await pickGuard()
      type('Movement form notes')
      fireEvent.click(screen.getByRole('button', { name: 'Change guard' }))
      fireEvent.click(await dialogBtn('Discard'))
      await gone()
      fireEvent.click(await screen.findByRole('button', { name: /Dela Cruz, Juan/ }))
      await screen.findByTestId('panel-Movement form')
      cancelForm()
      expect(onClose).toHaveBeenCalledTimes(1)
      noDialog()
    })

    it('a fixed guard (surface handed one) offers no Change guard at all', () => {
      renderModal(fixed())
      expect(screen.queryByRole('button', { name: 'Change guard' })).toBeNull()
    })
  })

describe('QuickFileModal discard guard across a sign-out', () => {
  it('a pending Movement⇄Request switch does not mount the other form once a sign-out was confirmed before Discard', async () => {
    const r = fixed()
    const { rerender } = render(<QuickFileModal userId="u1" req={r} onClose={onClose} />)
    type('Movement form notes')
    fireEvent.click(tab('Request'))
    expect(await dialog()).toHaveTextContent('switch to the Request form')
    rerender(<QuickFileModal signedOut req={r} onClose={onClose} />)
    fireEvent.click(await dialogBtn('Discard'))
    await gone()
    expect(screen.queryByTestId('panel-Request form')).toBeNull()
    expect(screen.getByTestId('panel-Movement form')).toBeTruthy()
    expect((screen.getByLabelText('Movement form notes') as HTMLInputElement).value).toBe('typed')
  })

  it('a new open request does not swap the form kept open through a sign-out', () => {
    const r = fixed()
    const { rerender } = render(<QuickFileModal userId="u1" req={r} onClose={onClose} />)
    expect(screen.getByTestId('panel-Movement form')).toBeTruthy()
    rerender(<QuickFileModal signedOut req={r} onClose={onClose} />)
    rerender(<QuickFileModal signedOut req={fixed({ kind: 'request' })} onClose={onClose} />)
    expect(screen.getByTestId('panel-Movement form')).toBeTruthy()
    expect(screen.queryByTestId('panel-Request form')).toBeNull()
  })

  // The kept form is frozen: nothing the modal renders follows a request that arrives while it is locked, even one that
  // pins its own kind (lockKind, as the movements-requests toolbar sends).
  describe('a new request that arrives while the kept form is locked', () => {
    const oldSubmitted = vi.fn()
    const newSubmitted = vi.fn()
    const first = () => fixed({
      audience: 'supervisor', detachments: [{ id: 'old-d', name: 'Old' }], onSubmitted: oldSubmitted,
    })
    const incoming = () => fixed({
      kind: 'request', lockKind: true, audience: 'admin', detachments: [{ id: 'new-d', name: 'New' }], onSubmitted: newSubmitted,
    })
    const lockedFirst = (initialReq: QuickFileRequestInput) => {
      const view = render(<QuickFileModal userId="u1" req={initialReq} onClose={onClose} />)
      type('Movement form notes')
      view.rerender(<QuickFileModal signedOut req={initialReq} onClose={onClose} />)
      return view
    }

    it('with lockKind and another kind: the panel keeps its kind, id, entries, audience, detachments and callbacks (signed out)', () => {
      const { rerender } = lockedFirst(first())
      rerender(<QuickFileModal signedOut req={incoming()} onClose={onClose} />)
      expect(screen.queryByTestId('panel-Request form')).toBeNull()
      const panel = screen.getByTestId('panel-Movement form')
      expect(panel.getAttribute('data-user-id')).toBe('u1')
      expect(panel.getAttribute('data-audience')).toBe('supervisor')
      expect(panel.getAttribute('data-detachments')).toBe('old-d')
      expect((screen.getByLabelText('Movement form notes') as HTMLInputElement).value).toBe('typed')
      expect(screen.queryAllByRole('tab').length).toBeGreaterThan(0) // the old request did not pin its kind, so its toggle stays
      fireEvent.click(screen.getByRole('button', { name: 'Submit form' }))
      expect(oldSubmitted).toHaveBeenCalledTimes(1)
      expect(newSubmitted).not.toHaveBeenCalled()
    })

    it('with lockKind and another kind: the same holds when another account signed in', () => {
      const initialReq = first()
      const { rerender } = render(<QuickFileModal userId="u1" req={initialReq} onClose={onClose} />)
      type('Movement form notes')
      rerender(<QuickFileModal userId="u2" req={initialReq} onClose={onClose} />)
      rerender(<QuickFileModal userId="u2" req={incoming()} onClose={onClose} />)
      expect(screen.queryByTestId('panel-Request form')).toBeNull()
      expect(screen.getByTestId('panel-Movement form').getAttribute('data-user-id')).toBe('u1')
      expect((screen.getByLabelText('Movement form notes') as HTMLInputElement).value).toBe('typed')
    })

    it('a request that pins the OLD kind keeps its toggle hidden, and a new one that does not cannot reveal it', () => {
      const pinned = fixed({ lockKind: true })
      const { rerender } = lockedFirst(pinned)
      expect(screen.queryAllByRole('tab')).toHaveLength(0)
      rerender(<QuickFileModal signedOut req={fixed()} onClose={onClose} />)
      expect(screen.queryAllByRole('tab')).toHaveLength(0)
      expect(screen.getByTestId('panel-Movement form')).toBeTruthy()
    })

    it('"Change guard" follows the accepted request, not the new one', async () => {
      const initialReq = picking()
      const { rerender } = render(<QuickFileModal userId="u1" req={initialReq} onClose={onClose} />)
      fireEvent.click(await screen.findByRole('button', { name: /Dela Cruz, Juan/ }))
      await screen.findByTestId('panel-Movement form')
      expect(screen.getByRole('button', { name: 'Change guard' })).toBeTruthy()
      rerender(<QuickFileModal signedOut req={initialReq} onClose={onClose} />)
      rerender(<QuickFileModal signedOut req={fixed()} onClose={onClose} />)
      expect(screen.getByRole('button', { name: 'Change guard' })).toBeTruthy()
    })

    // The lock lifting is not consent to replace the kept form: the pending request goes through the discard prompt.
    describe('when the lock lifts because the same account signed in again with a request pending', () => {
      const pendingFlow = (typed: boolean) => {
        const initialReq = first()
        const view = render(<QuickFileModal userId="u1" req={initialReq} onClose={onClose} />)
        if (typed) type('Movement form notes')
        view.rerender(<QuickFileModal signedOut req={initialReq} onClose={onClose} />)
        const pending = incoming()
        view.rerender(<QuickFileModal signedOut req={pending} onClose={onClose} />)
        const signIn = () => view.rerender(<QuickFileModal userId="u1" req={pending} onClose={onClose} />)
        return { ...view, pending, signIn }
      }
      const keptFormIntact = () => {
        expect(screen.queryByTestId('panel-Request form')).toBeNull()
        expect(screen.getByTestId('panel-Movement form').getAttribute('data-audience')).toBe('supervisor')
        expect((screen.getByLabelText('Movement form notes') as HTMLInputElement).value).toBe('typed')
      }

      it('a dirty form asks before it is replaced, and nothing changes until the user confirms', async () => {
        const { signIn } = pendingFlow(true)
        signIn()
        expect(await dialog()).toHaveTextContent('Discard your entries')
        keptFormIntact()
        fireEvent.click(screen.getByRole('button', { name: 'Submit form', hidden: true })) // the open dialog hides the form from the a11y tree
        expect(oldSubmitted).toHaveBeenCalledTimes(1)
        expect(newSubmitted).not.toHaveBeenCalled()
      })

      it('Cancel keeps the form and its request, and the dropped request is not offered again on a rerender', async () => {
        const { signIn, rerender, pending } = pendingFlow(true)
        signIn()
        await dialog()
        fireEvent.click(await dialogBtn('Cancel'))
        await gone()
        keptFormIntact()
        rerender(<QuickFileModal userId="u1" req={pending} onClose={onClose} />)
        rerender(<QuickFileModal userId="u1" signedOut={false} req={pending} onClose={onClose} />)
        noDialog()
        keptFormIntact()
        fireEvent.click(screen.getByRole('button', { name: 'Submit form' }))
        expect(oldSubmitted).toHaveBeenCalledTimes(1)
        expect(newSubmitted).not.toHaveBeenCalled()
      })

      it('Confirm applies the pending request', async () => {
        const { signIn } = pendingFlow(true)
        signIn()
        fireEvent.click(await dialogBtn('Discard'))
        await gone()
        const panel = await screen.findByTestId('panel-Request form')
        expect(panel.getAttribute('data-user-id')).toBe('u1')
        expect(screen.queryByTestId('panel-Movement form')).toBeNull()
        fireEvent.click(screen.getByRole('button', { name: 'Submit form' }))
        expect(newSubmitted).toHaveBeenCalledTimes(1)
        expect(oldSubmitted).not.toHaveBeenCalled()
      })

      it('a clean form takes the pending request without a prompt', async () => {
        const { signIn } = pendingFlow(false)
        signIn()
        const panel = await screen.findByTestId('panel-Request form')
        expect(panel.getAttribute('data-user-id')).toBe('u1')
        noDialog()
        expect(screen.queryByTestId('panel-Movement form')).toBeNull()
        fireEvent.click(screen.getByRole('button', { name: 'Submit form' }))
        expect(newSubmitted).toHaveBeenCalledTimes(1)
        expect(oldSubmitted).not.toHaveBeenCalled()
      })

      // The lock returns while the prompt is open: Discard must not mount the held request's form under the latched id,
      // and the request must be offered again at the next lift.
      const relock: [string, (rerender: (ui: React.ReactElement) => void, pending: QuickFileRequestInput) => void][] = [
        ['a sign-out', (rerender, pending) => rerender(<QuickFileModal signedOut req={pending} onClose={onClose} />)],
        ['another account signing in', (rerender, pending) => rerender(<QuickFileModal userId="u2" req={pending} onClose={onClose} />)],
      ]
      it.each(relock)('locked again by %s while the prompt is open: Discard changes nothing, and the next lift offers it again', async (_name, lockAgain) => {
        const { signIn, rerender, pending } = pendingFlow(true)
        signIn()
        expect(await dialog()).toHaveTextContent('Discard your entries and open the new request?')
        lockAgain(rerender, pending)
        fireEvent.click(await dialogBtn('Discard'))
        await gone()
        keptFormIntact()
        expect(screen.getByTestId('panel-Movement form').getAttribute('data-user-id')).toBe('u1')
        expect(screen.getByTestId('panel-Movement form').getAttribute('data-detachments')).toBe('old-d')
        signIn()
        expect(await dialog()).toHaveTextContent('Discard your entries and open the new request?')
        keptFormIntact()
        fireEvent.click(screen.getByRole('button', { name: 'Submit form', hidden: true })) // submitting clears the dirty flag, so only after the re-offer
        expect(oldSubmitted).toHaveBeenCalledTimes(1)
        expect(newSubmitted).not.toHaveBeenCalled()
      })

      it('a close from outside while locked, with a request pending, still closes the form', () => {
        const { rerender } = pendingFlow(true)
        rerender(<QuickFileModal signedOut req={null} onClose={onClose} />)
        expect(screen.queryByTestId('panel-Movement form')).toBeNull()
        expect(screen.queryByTestId('panel-Request form')).toBeNull()
      })
    })

    it('when the form is closed instead, the request that arrived while locked is dropped and the next open uses its own request', async () => {
      const { rerender } = lockedFirst(first())
      rerender(<QuickFileModal signedOut req={incoming()} onClose={onClose} />)
      rerender(<QuickFileModal userId="u2" req={null} onClose={onClose} />)
      expect(screen.queryByTestId('panel-Movement form')).toBeNull()
      expect(screen.queryByTestId('panel-Request form')).toBeNull()
      const next = fixed({ audience: 'supervisor', detachments: [{ id: 'next-d', name: 'Next' }] })
      rerender(<QuickFileModal userId="u2" req={next} onClose={onClose} />)
      const panel = await screen.findByTestId('panel-Movement form')
      expect(panel.getAttribute('data-user-id')).toBe('u2')
      expect(panel.getAttribute('data-detachments')).toBe('next-d')
      expect((screen.getByLabelText('Movement form notes') as HTMLInputElement).value).toBe('')
    })
  })
})
})
