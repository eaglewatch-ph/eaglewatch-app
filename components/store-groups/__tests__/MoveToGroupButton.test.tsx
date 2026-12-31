import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, fireEvent, waitFor, act } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { Suspense, startTransition, use, useState } from 'react'

const h = vi.hoisted(() => ({ move: vi.fn(), refresh: vi.fn() }))
// h34: the repaint is the hook's safe refresh (the hook itself is tested in lib/ui); `h.refresh` stands for the refresh it issues. A bare router.refresh() would find no router here.
vi.mock('@/lib/ui/safe-refresh', () => ({ useSafeRefresh: () => () => { h.refresh(); return Promise.resolve('refreshed') } }))
vi.mock('@/lib/store-groups/actions', () => ({ moveStoreGroupBranch: (i: unknown) => h.move(i) }))

import MoveToGroupButton from '../MoveToGroupButton'
import { SIGNED_OUT_BODY, SIGNED_OUT_NOTE } from '@/lib/auth/signed-out'

const targets = [
  { storeGroup: 1, name: 'Iloilo', anchorId: 'a1', memberIds: ['a1', 'a2'], members: [], relieverId: null },
  { storeGroup: 2, name: null, anchorId: 'a3', memberIds: ['a3'], members: [], relieverId: null },
]
beforeEach(() => { h.move.mockReset(); h.refresh.mockReset() })
const open = () => fireEvent.click(screen.getByRole('button', { name: 'Assign' }))

describe('MoveToGroupButton', () => {
  it('aria-expanded tracks the popover; Escape closes it', () => {
    render(<MoveToGroupButton detachmentId="d" currentGroup={1} targets={targets} triggerLabel="Assign" title="Assign group" />)
    const trigger = screen.getByRole('button', { name: 'Assign' })
    expect(trigger.getAttribute('aria-expanded')).toBe('false')
    open()
    expect(trigger.getAttribute('aria-expanded')).toBe('true')
    fireEvent.keyDown(document, { key: 'Escape' })
    expect(trigger.getAttribute('aria-expanded')).toBe('false')
  })
  it('opened from the keyboard, the first choice has the focus; closing gives it back, but never pulls it from what was clicked outside', async () => {
    const user = userEvent.setup()
    render(<><input aria-label="elsewhere" /><MoveToGroupButton detachmentId="d" currentGroup={1} targets={targets} triggerLabel="Assign" title="Assign group" /></>)
    const trigger = screen.getByRole('button', { name: 'Assign' })
    trigger.focus()
    await user.keyboard('{Enter}')
    // The current group (1) is disabled, so the first choice is group 2.
    await waitFor(() => expect(screen.getByRole('button', { name: '2' })).toHaveFocus())
    await user.keyboard('{Escape}')
    expect(trigger).toHaveFocus()
    open()
    const elsewhere = screen.getByRole('textbox', { name: 'elsewhere' })
    fireEvent.mouseDown(elsewhere)
    elsewhere.focus()
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(elsewhere).toHaveFocus()
  })
  it('pills read "1 · Iloilo"; the current group is disabled; joining sends anchor + members', async () => {
    h.move.mockResolvedValue({ ok: true, data: { storeGroup: 2, name: null } })
    render(<MoveToGroupButton detachmentId="d" currentGroup={1} targets={targets} triggerLabel="Assign" title="Assign group" />)
    open()
    expect((screen.getByRole('button', { name: '1 · Iloilo' }) as HTMLButtonElement).disabled).toBe(true)
    fireEvent.click(screen.getByRole('button', { name: '2' }))
    await waitFor(() => expect(h.move).toHaveBeenCalledWith({ detachmentId: 'd', mode: 'join', anchorId: 'a3', seenMembers: ['a3'] }))
    await waitFor(() => expect(h.refresh).toHaveBeenCalled())
  })
  it('"+ New group" and "Remove from group" send their modes; Remove only when grouped', async () => {
    h.move.mockResolvedValue({ ok: true, data: { storeGroup: 3, name: null } })
    const { rerender } = render(<MoveToGroupButton detachmentId="d" currentGroup={null} targets={targets} triggerLabel="Move" title="Move" />)
    fireEvent.click(screen.getByRole('button', { name: 'Move' }))
    expect(screen.queryByRole('button', { name: 'Remove from group' })).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: '+ New group' }))
    await waitFor(() => expect(h.move).toHaveBeenCalledWith({ detachmentId: 'd', mode: 'new' }))
    rerender(<MoveToGroupButton detachmentId="d" currentGroup={1} targets={targets} triggerLabel="Move" title="Move" />)
    fireEvent.click(screen.getByRole('button', { name: 'Move' }))
    fireEvent.click(screen.getByRole('button', { name: 'Remove from group' }))
    await waitFor(() => expect(h.move).toHaveBeenLastCalledWith({ detachmentId: 'd', mode: 'remove' }))
  })
  it('every option is disabled while a move is pending (double-click safe)', async () => {
    let resolve!: (v: unknown) => void
    h.move.mockReturnValue(new Promise((r) => { resolve = r }))
    render(<MoveToGroupButton detachmentId="d" currentGroup={null} targets={targets} triggerLabel="Assign" title="Assign group" />)
    open()
    fireEvent.click(screen.getByRole('button', { name: '+ New group' }))
    await waitFor(() => expect((screen.getByRole('button', { name: '+ New group' }) as HTMLButtonElement).disabled).toBe(true))
    fireEvent.click(screen.getByRole('button', { name: '+ New group' }))
    expect(h.move).toHaveBeenCalledTimes(1)
    resolve({ ok: true, data: { storeGroup: 3, name: null } })
    await waitFor(() => expect(h.refresh).toHaveBeenCalled())   // let the state update land inside the test
  })
  it('a refusal is shown inline and the popover stays open', async () => {
    h.move.mockResolvedValue({ error: 'This group changed — refresh the page and try again.' })
    render(<MoveToGroupButton detachmentId="d" currentGroup={null} targets={targets} triggerLabel="Assign" title="Assign group" />)
    open()
    fireEvent.click(screen.getByRole('button', { name: '1 · Iloilo' }))
    await waitFor(() => expect(screen.getByRole('alert').textContent).toContain('refresh'))
    expect(screen.getByRole('button', { name: 'Assign' }).getAttribute('aria-expanded')).toBe('true')
  })
  it('a REJECTED action (role refusal throws) shows an error and re-enables every option', async () => {
    h.move.mockRejectedValue(new Error('Forbidden'))
    render(<MoveToGroupButton detachmentId="d" currentGroup={null} targets={targets} triggerLabel="Assign" title="Assign group" />)
    open()
    fireEvent.click(screen.getByRole('button', { name: '+ New group' }))
    await waitFor(() => expect(screen.getByRole('alert').textContent).toContain('try again'))
    expect((screen.getByRole('button', { name: '+ New group' }) as HTMLButtonElement).disabled).toBe(false)
    expect((screen.getByRole('button', { name: '1 · Iloilo' }) as HTMLButtonElement).disabled).toBe(false)
    expect(screen.getByRole('button', { name: 'Assign' }).getAttribute('aria-expanded')).toBe('true')
    // The move may have landed with only the response lost: one re-read.
    await waitFor(() => expect(h.refresh).toHaveBeenCalledTimes(1))
  })
  it('a signed-out rejection says to sign in and does not re-read (a session-less GET would leave the page)', async () => {
    h.move.mockRejectedValue(new Error(SIGNED_OUT_BODY))
    render(<MoveToGroupButton detachmentId="d" currentGroup={null} targets={targets} triggerLabel="Assign" title="Assign group" />)
    open()
    fireEvent.click(screen.getByRole('button', { name: '+ New group' }))
    await waitFor(() => expect(screen.getByRole('alert').textContent).toBe(SIGNED_OUT_NOTE))
    expect(h.refresh).not.toHaveBeenCalled()
  })
  it('a stale error is cleared when the popover closes and reopens (Escape, outside click, trigger toggle)', async () => {
    h.move.mockResolvedValue({ error: 'This group changed — refresh the page and try again.' })
    render(<MoveToGroupButton detachmentId="d" currentGroup={null} targets={targets} triggerLabel="Assign" title="Assign group" />)
    const trigger = screen.getByRole('button', { name: 'Assign' })
    const failOnce = async () => {
      open()
      fireEvent.click(screen.getByRole('button', { name: '1 · Iloilo' }))
      await waitFor(() => expect(screen.getByRole('alert')).toBeTruthy())
    }
    await failOnce()
    fireEvent.keyDown(document, { key: 'Escape' })
    open()
    expect(screen.queryByRole('alert')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: '1 · Iloilo' }))
    await waitFor(() => expect(screen.getByRole('alert')).toBeTruthy())
    fireEvent.mouseDown(document.body)
    open()
    expect(screen.queryByRole('alert')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: '1 · Iloilo' }))
    await waitFor(() => expect(screen.getByRole('alert')).toBeTruthy())
    fireEvent.click(trigger)   // toggle closed
    fireEvent.click(trigger)   // reopen
    expect(screen.queryByRole('alert')).toBeNull()
  })

  // Fix round 1, item A: the popover is portalled to <body> and positioned with position:fixed from
  // the trigger's rect, so overflow-auto / overflow-hidden ancestors cannot clip it.
  describe('portalled popover', () => {
    const rect = (r: Partial<DOMRect>) => ({ x: 0, y: 0, width: 0, height: 0, top: 0, left: 0, right: 0, bottom: 0, toJSON: () => ({}), ...r }) as DOMRect
    const mockTrigger = (r: Partial<DOMRect>) =>
      vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(() => rect(r))
    afterEach(() => { vi.restoreAllMocks() })
    const renderIn = () => render(
      <div data-testid="clip" style={{ overflow: 'hidden' }}>
        <MoveToGroupButton detachmentId="d" currentGroup={1} targets={targets} triggerLabel="Assign" title="Assign group" />
      </div>,
    )
    const dialog = () => screen.getByRole('dialog', { name: 'Assign group' })

    it('renders in document.body, outside the trigger wrapper and any clipping ancestor, position:fixed', () => {
      renderIn()
      open()
      const d = dialog()
      expect(d.parentElement).toBe(document.body)
      expect(screen.getByTestId('clip').contains(d)).toBe(false)
      expect(d.style.position).toBe('fixed')
    })
    it('keeps the sr-only status live region next to the trigger (not in the portal)', () => {
      renderIn()
      const status = screen.getByRole('status')
      expect(screen.getByTestId('clip').contains(status)).toBe(true)
    })
    it('an outside mousedown closes it; a mousedown inside the portalled popover does not', () => {
      renderIn()
      open()
      fireEvent.mouseDown(screen.getByRole('button', { name: '+ New group' }))
      fireEvent.mouseDown(dialog())
      expect(screen.getByRole('button', { name: 'Assign' }).getAttribute('aria-expanded')).toBe('true')
      fireEvent.mouseDown(document.body)
      expect(screen.queryByRole('dialog')).toBeNull()
      expect(screen.getByRole('button', { name: 'Assign' }).getAttribute('aria-expanded')).toBe('false')
    })
    it('Escape closes it and removes the portal', () => {
      renderIn()
      open()
      expect(dialog()).toBeTruthy()
      fireEvent.keyDown(document, { key: 'Escape' })
      expect(screen.queryByRole('dialog')).toBeNull()
    })
    it('opens below the trigger when there is room', () => {
      Object.defineProperty(window, 'innerHeight', { configurable: true, value: 800 })
      Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1200 })
      mockTrigger({ top: 100, bottom: 130, left: 300, right: 360, width: 60, height: 30 })
      renderIn()
      open()
      expect(dialog().style.top).toBe('134px')
      expect(dialog().style.bottom).toBe('')
      expect(dialog().style.left).toBe('300px')
      expect(dialog().style.maxHeight).toBe('650px')   // 800 - 130 - 4 - 16: a longer menu scrolls
    })
    it('flips ABOVE the trigger when there is not enough room below', () => {
      Object.defineProperty(window, 'innerHeight', { configurable: true, value: 800 })
      Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1200 })
      mockTrigger({ top: 740, bottom: 770, left: 300, right: 360, width: 60, height: 30 })
      renderIn()
      open()
      expect(dialog().style.bottom).toBe('64px')   // 800 - 740 + 4 gap
      expect(dialog().style.top).toBe('')
      expect(dialog().style.maxHeight).toBe('720px')   // 740 - 4 - 16
    })
    it('clamps inside a 375px phone viewport with a 16px gutter (right edge)', () => {
      Object.defineProperty(window, 'innerHeight', { configurable: true, value: 700 })
      Object.defineProperty(window, 'innerWidth', { configurable: true, value: 375 })
      mockTrigger({ top: 100, bottom: 144, left: 300, right: 360, width: 60, height: 44 })
      renderIn()
      open()
      expect(dialog().style.width).toBe('240px')
      expect(dialog().style.left).toBe('119px')   // 375 - 16 - 240
    })
    it('never goes under the left gutter, and shrinks to fit a very narrow viewport', () => {
      Object.defineProperty(window, 'innerHeight', { configurable: true, value: 700 })
      Object.defineProperty(window, 'innerWidth', { configurable: true, value: 260 })
      mockTrigger({ top: 100, bottom: 144, left: 2, right: 62, width: 60, height: 44 })
      renderIn()
      open()
      expect(dialog().style.width).toBe('228px')   // 260 - 2 * 16
      expect(dialog().style.left).toBe('16px')
    })
    it('re-anchors on scroll (capture) while open and stops listening once closed', () => {
      Object.defineProperty(window, 'innerHeight', { configurable: true, value: 800 })
      Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1200 })
      const spy = mockTrigger({ top: 100, bottom: 130, left: 300, right: 360, width: 60, height: 30 })
      renderIn()
      open()
      expect(dialog().style.top).toBe('134px')
      spy.mockImplementation(() => rect({ top: 200, bottom: 230, left: 300, right: 360, width: 60, height: 30 }))
      fireEvent.scroll(screen.getByTestId('clip'))
      expect(dialog().style.top).toBe('234px')
      fireEvent.keyDown(document, { key: 'Escape' })
      expect(screen.queryByRole('dialog')).toBeNull()
    })
    it('after a successful move the options are usable again while the refresh is still in flight', async () => {
      let resolveRefresh: (() => void) | null = null
      function Suspender({ p }: { p: Promise<void> | null }) { if (p) use(p); return null }
      function Harness() {
        const [p, setP] = useState<Promise<void> | null>(null)
        h.refresh.mockImplementation(() => {
          const promise = new Promise<void>((r) => { resolveRefresh = r })
          startTransition(() => setP(promise))
        })
        return (
          <>
            <MoveToGroupButton detachmentId="d" currentGroup={1} targets={targets} triggerLabel="Assign" title="Assign group" />
            <Suspense fallback={null}><Suspender p={p} /></Suspense>
          </>
        )
      }
      h.move.mockResolvedValue({ ok: true, data: { storeGroup: 3, name: null } })
      render(<Harness />)
      open()
      fireEvent.click(screen.getByRole('button', { name: '+ New group' }))
      await waitFor(() => expect(h.refresh).toHaveBeenCalledTimes(1))
      await act(async () => { await new Promise((r) => setTimeout(r, 30)) })
      open()   // reopen before the refresh lands
      expect((screen.getByRole('button', { name: '+ New group' }) as HTMLButtonElement).disabled).toBe(false)
      fireEvent.click(screen.getByRole('button', { name: '+ New group' }))
      await waitFor(() => expect(h.move).toHaveBeenCalledTimes(2))
      await act(async () => { (resolveRefresh as (() => void) | null)?.() })
    })
  })
})
