/**
 * @vitest-environment jsdom
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { readFileSync } from 'node:fs'
import { useState, type ReactNode } from 'react'
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react'

type Sess = { access_token: string; user?: { id: string } }
type AuthCb = (event: string, session: Sess | null) => void

const m = vi.hoisted(() => ({
  cb: null as null | AuthCb,
  unsubscribe: vi.fn(),
  push: vi.fn(),
  error: vi.fn(),
  dismiss: vi.fn(),
}))

vi.mock('@/lib/supabase/client', () => ({
  createClient: () => ({
    auth: {
      onAuthStateChange: (cb: AuthCb) => {
        m.cb = cb
        return { data: { subscription: { unsubscribe: m.unsubscribe } } }
      },
    },
  }),
}))
vi.mock('next/navigation', () => ({ useRouter: () => ({ push: m.push, replace: m.push }) }))
vi.mock('sonner', () => ({ toast: { error: (...a: unknown[]) => m.error(...a), dismiss: (...a: unknown[]) => m.dismiss(...a) } }))

vi.mock('@/app/dashboard/admin/reports/post-inspections/compliance/actions', () => ({
  amendInspectionSubmission: vi.fn(),
  voidInspectionSubmissions: vi.fn(),
  restoreInspectionSubmissions: vi.fn(),
  bulkAmendShift: vi.fn(),
}))
vi.mock('@/components/pickers/EmployeePicker', () => ({ default: () => null }))

import SessionExpiryGuard, { SESSION_EXPIRY_TOAST_ID } from '../SessionExpiryGuard'
import { LazyDialogShell } from '@/components/ui/lazy-dialog'
import AmendDialog from '@/app/dashboard/admin/reports/post-inspections/compliance/AmendDialog'
import CellBulkBar from '@/app/dashboard/admin/reports/post-inspections/compliance/CellBulkBar'
import { SIGNED_OUT_NOTE } from '@/lib/auth/signed-out'
import { PAGE_REFUSAL, Refusal } from '@/components/offline/ShellOwnerGate'
import { Dialog, DialogContent, DialogDescription, DialogTitle } from '@/components/ui/dialog'
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover'
import { markSignedOutLatch, resetSignedOutLatchForTests, releaseSignedOutLatch } from '@/lib/offline/notices'

const MARKER = 'ew:session-guard-reload'
const SESSION = { access_token: 'x' }
const USER_A = { access_token: 'a', user: { id: 'user-a' } }
const USER_B = { access_token: 'b', user: { id: 'user-b' } }

// The guard is told which user the server rendered the page for (the layout's auth user id).
async function mountArmed(userId: string | null = 'user-a', sibling?: ReactNode) {
  vi.useFakeTimers()
  const view = render(sibling ? <>{sibling}<SessionExpiryGuard userId={userId} /></> : <SessionExpiryGuard userId={userId} />)
  // The guard arms itself on the next timer tick, past the INITIAL_SESSION replay.
  await act(async () => { await vi.advanceTimersByTimeAsync(1) })
  vi.useRealTimers()
  return view
}

const emit = (event: string, session: Sess | null) => act(async () => { m.cb!(event, session) })

beforeEach(() => {
  m.cb = null
})

afterEach(() => {
  cleanup()
  resetSignedOutLatchForTests()
  vi.useRealTimers()
  vi.restoreAllMocks()
  m.push.mockClear(); m.error.mockClear(); m.dismiss.mockClear(); m.unsubscribe.mockClear()
})

describe('SessionExpiryGuard', () => {
  it('a lapse shows ONE persistent signed-out note and never navigates', async () => {
    await mountArmed()
    await emit('SIGNED_OUT', null)
    expect(m.error).toHaveBeenCalledTimes(1)
    const [msg, opts] = m.error.mock.calls[0]
    expect(msg).toBe(SIGNED_OUT_NOTE)
    expect(opts).toMatchObject({ id: SESSION_EXPIRY_TOAST_ID, duration: Infinity, action: { label: 'Sign in' } })
    expect(m.push).not.toHaveBeenCalled()
    // A second lapse event is deduped.
    await emit('SIGNED_OUT', null)
    await emit('TOKEN_REFRESHED', null)
    expect(m.error).toHaveBeenCalledTimes(1)
    expect(m.push).not.toHaveBeenCalled()
  })

  it('TOKEN_REFRESHED with no session is a lapse too', async () => {
    await mountArmed()
    await emit('TOKEN_REFRESHED', null)
    expect(m.error).toHaveBeenCalledTimes(1)
  })

  it('the Sign in action opens /login in a new tab (noopener) and keeps the note', async () => {
    const open = vi.spyOn(window, 'open').mockReturnValue(null)
    await mountArmed()
    await emit('SIGNED_OUT', null)
    const preventDefault = vi.fn()
    m.error.mock.calls[0][1].action.onClick({ preventDefault })
    expect(open).toHaveBeenCalledWith('/login', '_blank', 'noopener')
    expect(preventDefault).toHaveBeenCalled()
    expect(m.push).not.toHaveBeenCalled()
  })

  it('a session coming back dismisses the note and re-arms: a later lapse warns again', async () => {
    await mountArmed()
    await emit('SIGNED_OUT', null)
    expect(m.error).toHaveBeenCalledTimes(1)
    await emit('SIGNED_IN', SESSION)
    expect(m.dismiss).toHaveBeenCalledWith(SESSION_EXPIRY_TOAST_ID)
    await emit('SIGNED_OUT', null)
    expect(m.error).toHaveBeenCalledTimes(2)
  })

  it('TOKEN_REFRESHED with a session also dismisses and re-arms', async () => {
    await mountArmed()
    await emit('SIGNED_OUT', null)
    await emit('TOKEN_REFRESHED', SESSION)
    expect(m.dismiss).toHaveBeenCalledTimes(1)
    await emit('SIGNED_OUT', null)
    expect(m.error).toHaveBeenCalledTimes(2)
  })

  it('a session event while nothing is showing dismisses nothing', async () => {
    await mountArmed()
    await emit('SIGNED_IN', SESSION)
    await emit('TOKEN_REFRESHED', SESSION)
    expect(m.dismiss).not.toHaveBeenCalled()
    expect(m.error).not.toHaveBeenCalled()
  })

  it('INITIAL_SESSION and anything before the guard is armed are ignored', async () => {
    vi.useFakeTimers()
    render(<SessionExpiryGuard userId="user-a" />)
    // Synchronous replay on subscribe, before the arming tick.
    await act(async () => { m.cb!('INITIAL_SESSION', null) })
    await act(async () => { m.cb!('SIGNED_OUT', null) })
    expect(m.error).not.toHaveBeenCalled()
    await act(async () => { await vi.advanceTimersByTimeAsync(1) })
    vi.useRealTimers()
    await emit('INITIAL_SESSION', null)
    expect(m.error).not.toHaveBeenCalled()
    expect(m.push).not.toHaveBeenCalled()
  })

  it('a deliberate sign-out in this tab (sign-out latch set) shows no note', async () => {
    await mountArmed()
    markSignedOutLatch('user-a', null, 'so-test-1')
    await emit('SIGNED_OUT', null)
    expect(m.error).not.toHaveBeenCalled()
    // A failed sign-out releases the latch: a real lapse after that is shown again.
    releaseSignedOutLatch('so-test-1')
    await emit('SIGNED_OUT', null)
    expect(m.error).toHaveBeenCalledTimes(1)
  })

  describe('a different user signing in (shared phone)', () => {
    let reload: ReturnType<typeof vi.fn>
    beforeEach(() => {
      reload = vi.fn()
      vi.stubGlobal('location', { ...window.location, reload })
      window.sessionStorage.clear()
    })
    afterEach(() => { vi.unstubAllGlobals() })

    it('SIGNED_IN as another user does not dismiss the note, it reloads the tab', async () => {
      await mountArmed('user-a')
      await emit('SIGNED_OUT', null)
      expect(m.error).toHaveBeenCalledTimes(1)
      await emit('SIGNED_IN', USER_B)
      expect(m.dismiss).not.toHaveBeenCalled()
      expect(reload).toHaveBeenCalledTimes(1)
    })

    it('SIGNED_IN as the same user still dismisses the note and does not reload', async () => {
      await mountArmed('user-a')
      await emit('SIGNED_OUT', null)
      await emit('SIGNED_IN', USER_A)
      expect(m.dismiss).toHaveBeenCalledWith(SESSION_EXPIRY_TOAST_ID)
      expect(reload).not.toHaveBeenCalled()
    })

    it('another user refreshing a token or signing in while no note is showing also reloads (the page is still the first one), once', async () => {
      await mountArmed('user-a')
      await emit('TOKEN_REFRESHED', USER_B)
      expect(reload).toHaveBeenCalledTimes(1)
      // The same (owner, seen user) pair again, before the reload has replaced the document: no second reload.
      await emit('SIGNED_IN', USER_B)
      expect(reload).toHaveBeenCalledTimes(1)
    })

    it('online, another user\'s session event reloads exactly once', async () => {
      await mountArmed('user-a')
      await emit('SIGNED_IN', USER_B)
      expect(reload).toHaveBeenCalledTimes(1)
    })

    // The mismatch case table (owner A = the userId prop, seen B = the session user, both non-null):
    //  1 online, no marker            -> marker written, cover, ONE reload
    //  2 online, marker at mount      -> no reload, cover; the marker is one-shot (removed at mount)
    //  3 offline                      -> no reload, cover, pending; `online` -> case 1/2 once
    //  4 same user A                  -> note dismissed, cover + pending cleared
    //  5 no owner                     -> dismiss only
    describe('the mismatch state machine', () => {
      const cover = () => screen.queryByText(PAGE_REFUSAL)
      const setOnline = (on: boolean) => vi.spyOn(window.navigator, 'onLine', 'get').mockReturnValue(on)
      const goOnline = () => act(async () => { setOnline(true); window.dispatchEvent(new Event('online')) })

      it('1 online, no marker: writes the marker, reloads once, and covers the page in case a leave-prompt cancels the reload (R9-F1)', async () => {
        await mountArmed('user-a')
        await emit('SIGNED_IN', USER_B)
        expect(reload).toHaveBeenCalledTimes(1)
        expect(window.sessionStorage.getItem(MARKER)).toBe('user-a>user-b')
        expect(cover()).not.toBeNull()
        // The same pair again before the document is replaced: no second reload (it is covered instead).
        await emit('TOKEN_REFRESHED', USER_B)
        expect(reload).toHaveBeenCalledTimes(1)
      })

      it('2 online, marker present at mount (the reload did not help): no reload, the page is covered, the marker is removed at mount', async () => {
        window.sessionStorage.setItem(MARKER, 'user-a>user-b')
        await mountArmed('user-a')
        expect(window.sessionStorage.getItem(MARKER)).toBeNull()
        await emit('SIGNED_OUT', null)
        await emit('SIGNED_IN', USER_B)
        expect(reload).not.toHaveBeenCalled()
        expect(m.dismiss).not.toHaveBeenCalled()
        const dialog = screen.getByRole('alertdialog')
        expect(dialog.getAttribute('aria-modal')).toBe('true')
        expect(within(dialog).getByText(PAGE_REFUSAL)).toBeTruthy()
        expect(document.activeElement).toBe(dialog)
      })

      it('R8-F2: the marker is one-shot, so a later genuine swap in a NEW mount reloads', async () => {
        window.sessionStorage.setItem(MARKER, 'user-a>user-b')
        await mountArmed('user-a')
        await emit('SIGNED_IN', USER_A)
        await emit('SIGNED_IN', USER_B)
        // This mount saw the marker at start: the swap it reports is the one the reload did not fix.
        expect(reload).not.toHaveBeenCalled()
        cleanup()
        // A later page for user-a (no marker left in storage) gets a real swap: reload.
        await mountArmed('user-a')
        await emit('SIGNED_IN', USER_A)
        await emit('SIGNED_IN', USER_B)
        expect(reload).toHaveBeenCalledTimes(1)
      })

      it('3 offline: no reload, the page is covered; `online` then reloads once', async () => {
        setOnline(false)
        await mountArmed('user-a')
        await emit('SIGNED_OUT', null)
        await emit('SIGNED_IN', USER_B)
        await emit('TOKEN_REFRESHED', USER_B)
        expect(reload).not.toHaveBeenCalled()
        expect(cover()).not.toBeNull()
        expect(m.dismiss).not.toHaveBeenCalled()
        await goOnline()
        expect(reload).toHaveBeenCalledTimes(1)
        expect(window.sessionStorage.getItem(MARKER)).toBe('user-a>user-b')
        // The pending mismatch is spent: a second `online` does nothing.
        await goOnline()
        expect(reload).toHaveBeenCalledTimes(1)
      })

      it('3 offline with the marker present at mount: `online` does not reload, the cover stays', async () => {
        window.sessionStorage.setItem(MARKER, 'user-a>user-b')
        setOnline(false)
        await mountArmed('user-a')
        await emit('SIGNED_IN', USER_B)
        await goOnline()
        expect(reload).not.toHaveBeenCalled()
        expect(cover()).not.toBeNull()
      })

      it('3/4 offline mismatch then the owner signs in again: cover cleared, `online` does not reload', async () => {
        setOnline(false)
        await mountArmed('user-a')
        await emit('SIGNED_IN', USER_B)
        expect(cover()).not.toBeNull()
        await emit('SIGNED_IN', USER_A)
        expect(cover()).toBeNull()
        await goOnline()
        expect(reload).not.toHaveBeenCalled()
      })

      it('4 the owner\'s own session while covered (marker case) clears the cover', async () => {
        window.sessionStorage.setItem(MARKER, 'user-a>user-b')
        await mountArmed('user-a')
        await emit('SIGNED_IN', USER_B)
        expect(cover()).not.toBeNull()
        await emit('TOKEN_REFRESHED', USER_A)
        expect(cover()).toBeNull()
      })

      it('offline on a page where the shell gate\'s refusal already shows: the cover still goes up (the gate hides only the form, not the shell around it)', async () => {
        setOnline(false)
        const view = await mountArmed('user-a', <Refusal />)
        await emit('SIGNED_IN', USER_B)
        expect(screen.queryByRole('alertdialog')).not.toBeNull()
        expect(reload).not.toHaveBeenCalled()
        // ...but the deferred reload is still owed when the signal returns.
        await goOnline()
        expect(reload).toHaveBeenCalledTimes(1)
        view.unmount()
      })

      it('R9-B2: the foreign session ending drops the pending pair, so a later `online` does not reload a signed-out tab (even with the note already showing)', async () => {
        setOnline(false)
        await mountArmed('user-a')
        await emit('SIGNED_IN', USER_B)
        expect(cover()).not.toBeNull()
        await emit('SIGNED_OUT', null)
        // A second lapse event (note already showing) must not matter either.
        await emit('SIGNED_OUT', null)
        await goOnline()
        expect(reload).not.toHaveBeenCalled()
        expect(window.sessionStorage.getItem(MARKER)).toBeNull()
        // The cover stays: the previous user's page is still not usable.
        expect(cover()).not.toBeNull()
      })

      it('R9-B2: the pending pair is dropped even when the lapse is this tab\'s own deliberate sign-out', async () => {
        setOnline(false)
        await mountArmed('user-a')
        await emit('SIGNED_IN', USER_B)
        markSignedOutLatch('user-a', null, 'so-test-2')
        await emit('SIGNED_OUT', null)
        await goOnline()
        expect(reload).not.toHaveBeenCalled()
      })

      it('R9-B1: the cover blocks an open Radix modal: the rest of the document is inert, the cover is reachable, focus does not ping-pong', async () => {
        setOnline(false)
        const focusSpy = vi.spyOn(HTMLElement.prototype, 'focus')
        await mountArmed('user-a', (
          <Dialog open>
            <DialogContent>
              <DialogTitle>Confirm</DialogTitle>
              <DialogDescription>Under the cover</DialogDescription>
              <button type="button">Dialog action</button>
            </DialogContent>
          </Dialog>
        ))
        const dialogAction = screen.getByRole('button', { name: 'Dialog action', hidden: true })
        // Radix has locked the page's pointer events on the body: the cover must opt back in.
        expect(document.body.style.pointerEvents).toBe('none')
        await emit('SIGNED_IN', USER_B)
        const coverEl = screen.getByRole('alertdialog')
        expect(coverEl.className).toContain('pointer-events-auto')
        // Every other body child (the page, the Radix portal) is inert; the cover is not.
        expect(dialogAction.closest('[inert]')).not.toBeNull()
        expect(coverEl.closest('[inert]')).toBeNull()
        expect(coverEl.parentElement).toBe(document.body)
        expect(within(coverEl).getByRole('button', { name: 'Sign in' })).toBeTruthy()
        // No refocus loop between the cover and the dialog's focus trap.
        expect(focusSpy.mock.calls.length).toBeLessThan(20)
        // Uncovering restores the document.
        await emit('SIGNED_IN', USER_A)
        expect(document.querySelector('[inert]')).toBeNull()
      })

      it('R9-B1: a layer portalled into the body while the cover is up is made inert too, and restored when the cover goes', async () => {
        setOnline(false)
        await mountArmed('user-a')
        await emit('SIGNED_IN', USER_B)
        const late = document.createElement('div')
        late.setAttribute('aria-hidden', 'false')
        document.body.appendChild(late)
        await act(async () => { await Promise.resolve() })
        expect(late.hasAttribute('inert')).toBe(true)
        await emit('SIGNED_IN', USER_A)
        expect(late.hasAttribute('inert')).toBe(false)
        expect(late.getAttribute('aria-hidden')).toBe('false')
        late.remove()
      })

      // A page dialog whose open state the test drives from outside (as page code or Escape would).
      let setDialogOpen: (open: boolean) => void = () => {}
      function ControlledDialog({ initial }: { initial: boolean }) {
        const [open, setOpen] = useState(initial)
        setDialogOpen = setOpen
        return (
          <Dialog open={open} onOpenChange={setOpen}>
            <DialogContent>
              <DialogTitle>Confirm</DialogTitle>
              <DialogDescription>Under the cover</DialogDescription>
              <button type="button">Dialog action</button>
            </DialogContent>
          </Dialog>
        )
      }
      const pageNodesWithAriaHidden = () => Array.from(document.body.children).filter((el) => el.hasAttribute('aria-hidden'))

      it('R10-B1: a dialog that closes while the cover is up leaves no stale aria-hidden on the page once the cover lifts', async () => {
        setOnline(false)
        await mountArmed('user-a', <ControlledDialog initial />)
        await emit('SIGNED_IN', USER_B)
        await act(async () => { setDialogOpen(false) })
        await emit('SIGNED_IN', USER_A)
        expect(cover()).toBeNull()
        expect(document.querySelector('[inert]')).toBeNull()
        expect(pageNodesWithAriaHidden()).toEqual([])
      })

      it('R10-B1: a dialog that opens while the cover is up and is still open when it lifts keeps its aria-hidden on the page', async () => {
        setOnline(false)
        const view = await mountArmed('user-a', <ControlledDialog initial={false} />)
        await emit('SIGNED_IN', USER_B)
        await act(async () => { setDialogOpen(true) })
        await emit('SIGNED_IN', USER_A)
        expect(cover()).toBeNull()
        expect(view.container.getAttribute('aria-hidden')).toBe('true')
        expect(document.querySelector('[inert]')).toBeNull()
      })

      it('R10-B1: the cover never writes aria-hidden on page nodes, and an element that was already inert stays inert', async () => {
        setOnline(false)
        const pre = document.createElement('div')
        pre.setAttribute('inert', '')
        document.body.appendChild(pre)
        await mountArmed('user-a')
        await emit('SIGNED_IN', USER_B)
        expect(pageNodesWithAriaHidden()).toEqual([])
        await emit('SIGNED_IN', USER_A)
        expect(pre.hasAttribute('inert')).toBe(true)
        pre.remove()
      })

      it('R10-F1: the cover has the maximum z-index, above Sonner\'s toaster and every page layer', async () => {
        setOnline(false)
        await mountArmed('user-a')
        await emit('SIGNED_IN', USER_B)
        const coverEl = screen.getByRole('alertdialog')
        const z = Number(/z-\[(\d+)\]/.exec(coverEl.className)?.[1])
        expect(z).toBe(2147483647)
        const sonner = readFileSync('node_modules/sonner/dist/index.mjs', 'utf8')
        const sonnerMax = Math.max(...Array.from(sonner.matchAll(/z-index:\s*(\d+)/g), (x) => Number(x[1])))
        expect(sonnerMax).toBeGreaterThan(0)
        expect(z).toBeGreaterThan(sonnerMax)
      })

      it('R10-F2: Escape pressed on the cover does not reach the page: an open dialog stays open', async () => {
        setOnline(false)
        await mountArmed('user-a', <ControlledDialog initial />)
        await emit('SIGNED_IN', USER_B)
        const coverEl = screen.getByRole('alertdialog')
        const outer = vi.fn()
        document.addEventListener('keydown', outer)
        document.addEventListener('keyup', outer)
        fireEvent.keyDown(coverEl, { key: 'Escape' })
        fireEvent.keyUp(coverEl, { key: 'Escape' })
        expect(outer).not.toHaveBeenCalled()
        expect(screen.queryByRole('button', { name: 'Dialog action', hidden: true })).not.toBeNull()
        // The page is not hijacked after the cover lifts either.
        await emit('SIGNED_IN', USER_A)
        document.removeEventListener('keydown', outer)
        document.removeEventListener('keyup', outer)
        const after = vi.fn()
        document.addEventListener('keydown', after)
        fireEvent.keyDown(document.body, { key: 'a' })
        expect(after).toHaveBeenCalledTimes(1)
        document.removeEventListener('keydown', after)
      })

      it('R1-F1: keypress on the cover does not reach document either, and is not prevented', async () => {
        setOnline(false)
        await mountArmed('user-a')
        await emit('SIGNED_IN', USER_B)
        const outer = vi.fn()
        document.addEventListener('keypress', outer)
        // fireEvent returns false when preventDefault was called.
        const notPrevented = fireEvent.keyPress(screen.getByRole('alertdialog'), { key: 'a', charCode: 97 })
        document.removeEventListener('keypress', outer)
        expect(outer).not.toHaveBeenCalled()
        expect(notPrevented).toBe(true)
      })

      it('R10-F2: Tab and Enter/Space on the cover keep their default action (not prevented)', async () => {
        setOnline(false)
        await mountArmed('user-a')
        await emit('SIGNED_IN', USER_B)
        const signIn = within(screen.getByRole('alertdialog')).getByRole('button', { name: 'Sign in' })
        for (const key of ['Tab', 'Enter', ' ']) {
          // fireEvent returns false when preventDefault was called.
          expect(fireEvent.keyDown(signIn, { key })).toBe(true)
          expect(fireEvent.keyUp(signIn, { key })).toBe(true)
        }
      })

      // R11-B1: handlers the page registered on window in the CAPTURE phase BEFORE the cover mounted run before (and
      // regardless of) the cover's own stopPropagation, so each one that can act on the page must stand down while covered.
      describe('R11-B1: page window-capture key handlers stand down while the cover is up', () => {
        const detail = {
          submission: { id: 's1', post_id: 'p1', shift: 'DS', guard_name_snapshot: 'Synthetic Guard', guard_id: null, updated_at: '2026-01-01T00:00:00Z' },
          posts: [{ id: 'p1', name: 'Post 1' }],
        } as unknown as Parameters<typeof AmendDialog>[0]['detail']
        const coverNode = () => screen.getByRole('alertdialog', { name: 'This page belongs to another account' })

        it('the lazy-dialog shell (window capture Escape) is not dismissed by Escape on the cover', async () => {
          setOnline(false)
          const onDismiss = vi.fn()
          await mountArmed('user-a', <LazyDialogShell role="dialog" label="Loading thing" onDismiss={onDismiss} restoreFocus={() => {}} />)
          fireEvent.keyDown(document.body, { key: 'Escape' })
          expect(onDismiss).toHaveBeenCalledTimes(1) // sanity: the handler is live while uncovered
          await emit('SIGNED_IN', USER_B)
          fireEvent.keyDown(coverNode(), { key: 'Escape' })
          expect(onDismiss).toHaveBeenCalledTimes(1)
          // Once the cover lifts the page works again.
          await emit('SIGNED_IN', USER_A)
          fireEvent.keyDown(document.body, { key: 'Escape' })
          expect(onDismiss).toHaveBeenCalledTimes(2)
        })

        it('AmendDialog keeps its unsaved edits: Escape on the cover does not call onClose', async () => {
          setOnline(false)
          const onClose = vi.fn()
          await mountArmed('user-a', <AmendDialog detail={detail} onClose={onClose} onAmended={() => {}} />)
          await emit('SIGNED_IN', USER_B)
          fireEvent.keyDown(coverNode(), { key: 'Escape' })
          expect(onClose).not.toHaveBeenCalled()
          await emit('SIGNED_IN', USER_A)
          fireEvent.keyDown(document.body, { key: 'Escape' })
          expect(onClose).toHaveBeenCalledTimes(1)
        })

        it('CellBulkBar keeps the typed reason: Escape on the cover does not close its modal', async () => {
          setOnline(false)
          await mountArmed('user-a', <CellBulkBar selectedIds={['s1']} onClear={() => {}} onDone={() => {}} />)
          fireEvent.click(screen.getByRole('button', { name: 'Void…' }))
          fireEvent.change(screen.getByRole('textbox', { name: 'Reason' }), { target: { value: 'typed reason' } })
          await emit('SIGNED_IN', USER_B)
          fireEvent.keyDown(coverNode(), { key: 'Escape' })
          expect((screen.getByRole('textbox', { name: 'Reason', hidden: true }) as HTMLTextAreaElement).value).toBe('typed reason')
          await emit('SIGNED_IN', USER_A)
          fireEvent.keyDown(document.body, { key: 'Escape' })
          expect(screen.queryByRole('textbox', { name: 'Reason' })).toBeNull()
        })

        it('a window-capture listener registered AFTER the cover mounted does not hear keys either', async () => {
          setOnline(false)
          await mountArmed('user-a')
          await emit('SIGNED_IN', USER_B)
          const late = vi.fn()
          window.addEventListener('keydown', late, true)
          fireEvent.keyDown(coverNode(), { key: 'Escape' })
          window.removeEventListener('keydown', late, true)
          expect(late).not.toHaveBeenCalled()
        })
      })

      // R11-F1: a pointer press on the cover (or its Sign in) must not reach document, where Radix's DismissableLayer
      // and the app's own click-outside handlers close the previous user's dialog, picker or menu.
      describe('R11-F1: pointer presses on the cover do not reach the covered page', () => {
        const coverNode = () => screen.getByRole('alertdialog', { name: 'This page belongs to another account' })
        const targets: Record<string, () => HTMLElement> = {
          'the cover': coverNode,
          'Sign in': () => within(coverNode()).getByRole('button', { name: 'Sign in' }),
        }
        for (const [name, target] of Object.entries(targets)) {
          it(`${name}: no press event bubbles to document and an open Radix dialog stays open (mouse and touch)`, async () => {
            setOnline(false)
            vi.spyOn(window, 'open').mockReturnValue(null)
            await mountArmed('user-a', <ControlledDialog initial />)
            await emit('SIGNED_IN', USER_B)
            const seen = vi.fn()
            const types = ['pointerdown', 'pointerup', 'mousedown', 'mouseup', 'touchstart', 'touchend']
            for (const t of types) document.addEventListener(t, seen)
            const el = target()
            fireEvent.pointerDown(el, { pointerType: 'mouse', button: 0 })
            fireEvent.pointerUp(el, { pointerType: 'mouse', button: 0 })
            fireEvent.mouseDown(el)
            fireEvent.mouseUp(el)
            fireEvent.pointerDown(el, { pointerType: 'touch' })
            fireEvent.touchStart(el)
            fireEvent.touchEnd(el)
            fireEvent.click(el)
            // Radix registers its touch dismissal on a document click; let any timers settle.
            await act(async () => { await new Promise((r) => setTimeout(r, 10)) })
            for (const t of types) document.removeEventListener(t, seen)
            expect(seen).not.toHaveBeenCalled()
            expect(screen.queryByRole('button', { name: 'Dialog action', hidden: true })).not.toBeNull()
          })
        }

        it('Sign in still opens /login in a new tab (click is not stopped)', async () => {
          setOnline(false)
          const open = vi.spyOn(window, 'open').mockReturnValue(null)
          await mountArmed('user-a', <ControlledDialog initial />)
          await emit('SIGNED_IN', USER_B)
          const signIn = targets['Sign in']()
          fireEvent.pointerDown(signIn)
          fireEvent.mouseDown(signIn)
          fireEvent.pointerUp(signIn)
          fireEvent.mouseUp(signIn)
          fireEvent.click(signIn)
          expect(open).toHaveBeenCalledWith('/login', '_blank', 'noopener')
          expect(screen.queryByRole('button', { name: 'Dialog action', hidden: true })).not.toBeNull()
        })

        it('presses reach the page again once the cover lifts', async () => {
          setOnline(false)
          await mountArmed('user-a')
          await emit('SIGNED_IN', USER_B)
          await emit('SIGNED_IN', USER_A)
          const probe = vi.fn()
          document.addEventListener('mousedown', probe)
          fireEvent.mouseDown(document.body)
          document.removeEventListener('mousedown', probe)
          expect(probe).toHaveBeenCalledTimes(1)
        })
      })

      // R11-F1 (focus): the cover takes focus on mount, and focus then moves between its own controls. That focusin
      // would bubble to document, where a NON-modal Radix layer (Popover) dismisses on focus outside.
      describe('R11-F1: focus moving into and within the cover does not reach the covered page', () => {
        const coverNode = () => screen.getByRole('alertdialog', { name: 'This page belongs to another account' })
        function PopoverPage() {
          const [open, setOpen] = useState(true)
          return (
            <Popover open={open} onOpenChange={setOpen}>
              <PopoverTrigger>Open popover</PopoverTrigger>
              <PopoverContent><button type="button">Popover action</button></PopoverContent>
            </Popover>
          )
        }
        const popoverOpen = () => screen.queryByRole('button', { name: 'Popover action', hidden: true }) !== null

        it('an open non-modal Popover stays open when the cover goes up and takes focus, and while focus moves inside the cover', async () => {
          setOnline(false)
          await mountArmed('user-a', <PopoverPage />)
          expect(popoverOpen()).toBe(true)
          // Only events whose target is INSIDE the cover count: the page element that loses focus fires its own focusout.
          const seenInside = vi.fn()
          const watch = (e: Event) => { if ((e.target as Element | null)?.closest('[data-account-mismatch-cover]')) seenInside(e.type) }
          document.addEventListener('focusin', watch)
          document.addEventListener('focusout', watch)
          await emit('SIGNED_IN', USER_B)
          const signIn = within(coverNode()).getByRole('button', { name: 'Sign in' })
          await act(async () => { signIn.focus(); coverNode().focus(); signIn.focus() })
          fireEvent.focusIn(signIn)
          fireEvent.focusOut(signIn)
          await act(async () => { await new Promise((r) => setTimeout(r, 10)) })
          document.removeEventListener('focusin', watch)
          document.removeEventListener('focusout', watch)
          expect(seenInside).not.toHaveBeenCalled()
          expect(popoverOpen()).toBe(true)
        })

        it('the cover still pulls focus back when it lands outside, and Tab/Enter on Sign in keep their default', async () => {
          setOnline(false)
          await mountArmed('user-a', <PopoverPage />)
          await emit('SIGNED_IN', USER_B)
          const stray = document.createElement('button')
          document.body.appendChild(stray)
          stray.setAttribute('tabindex', '0')
          await act(async () => { stray.focus() })
          // jsdom does not honour inert, so the focus lands on the stray element; the cover must take it back.
          expect(coverNode().contains(document.activeElement)).toBe(true)
          const signIn = within(coverNode()).getByRole('button', { name: 'Sign in' })
          for (const key of ['Tab', 'Enter', ' ']) expect(fireEvent.keyDown(signIn, { key })).toBe(true)
          stray.remove()
        })
      })

      it('5 no owner: only dismisses, no cover, no pending reload', async () => {
        setOnline(false)
        await mountArmed(null)
        await emit('SIGNED_OUT', null)
        await emit('SIGNED_IN', USER_B)
        expect(cover()).toBeNull()
        await goOnline()
        expect(reload).not.toHaveBeenCalled()
      })

      it('cleanup removes the online listener', async () => {
        const add = vi.spyOn(window, 'addEventListener')
        const remove = vi.spyOn(window, 'removeEventListener')
        await mountArmed('user-a')
        const added = add.mock.calls.filter(([t]) => t === 'online')
        expect(added).toHaveLength(1)
        cleanup()
        const removed = remove.mock.calls.filter(([t]) => t === 'online')
        expect(removed.map(([, h]) => h)).toEqual(added.map(([, h]) => h))
      })

      it('a pending mismatch dies with the guard: `online` after unmount reloads nothing', async () => {
        setOnline(false)
        await mountArmed('user-a')
        await emit('SIGNED_IN', USER_B)
        cleanup()
        await goOnline()
        expect(reload).not.toHaveBeenCalled()
      })
    })

    it('the owner is the user the server rendered for, not the first browser event: INITIAL_SESSION null then SIGNED_IN as another user reloads', async () => {
      await mountArmed('user-a')
      await emit('INITIAL_SESSION', null)
      await emit('SIGNED_IN', USER_B)
      expect(reload).toHaveBeenCalledTimes(1)
      expect(m.dismiss).not.toHaveBeenCalled()
    })

    it('impersonation start/stop re-renders the guard for another user: that user\'s own SIGNED_IN / refresh does not reload the page', async () => {
      const view = await mountArmed('user-a')
      await emit('INITIAL_SESSION', USER_A)
      view.rerender(<SessionExpiryGuard userId="user-b" />)
      await emit('SIGNED_IN', USER_B)
      await emit('TOKEN_REFRESHED', USER_B)
      expect(reload).not.toHaveBeenCalled()
      // ...and the OLD user's session turning up now is the foreign one.
      await emit('SIGNED_IN', USER_A)
      expect(reload).toHaveBeenCalledTimes(1)
    })

    it('no owner id (page rendered with no auth user): a session event only dismisses, never reloads', async () => {
      await mountArmed(null)
      await emit('SIGNED_OUT', null)
      await emit('SIGNED_IN', USER_B)
      expect(m.dismiss).toHaveBeenCalledWith(SESSION_EXPIRY_TOAST_ID)
      expect(reload).not.toHaveBeenCalled()
    })
  })

  it('unmounting dismisses a showing note and unsubscribes', async () => {
    await mountArmed()
    await emit('SIGNED_OUT', null)
    cleanup()
    expect(m.dismiss).toHaveBeenCalledWith(SESSION_EXPIRY_TOAST_ID)
    expect(m.unsubscribe).toHaveBeenCalled()
  })
})
