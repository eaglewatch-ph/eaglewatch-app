/**
 * @vitest-environment jsdom
 */
import { useRef, useState } from 'react'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'

const nav = vi.hoisted(() => ({ push: vi.fn() }))
vi.mock('next/navigation', () => ({
  usePathname: () => '/dashboard',
  useSearchParams: () => new URLSearchParams(),
  useRouter: () => ({ push: nav.push }),
}))
// useCommandActions reads the favourites context for the this-page commands.
vi.mock('@/components/nav/FavouritesProvider', () => ({ useOptionalFavourites: () => null }))
vi.mock('@/lib/employee-search', () => ({ searchEmployees: vi.fn(async () => []) }))
vi.mock('@/lib/detachment-search', () => ({ searchDetachments: vi.fn(async () => []) }))
vi.mock('@/app/(auth)/signout-action', () => ({ signOutAction: vi.fn(async () => {}) }))
vi.mock('sonner', () => ({ toast: { error: vi.fn(), warning: vi.fn() } }))

import { CmdKProvider, useCmdK } from '../CmdKProvider'
import type { PaletteCommand, PalettePage } from '@/lib/cmdk/types'
import { CmdKDialog } from '../CmdKDialog'
import SidebarShell from '@/components/nav/SidebarShell'
import { MobileNavProvider, MobileNavTrigger } from '@/components/nav/MobileNavContext'
import { useFocusTrap } from '@/lib/use-focus-trap'
import { ShortcutsProvider } from '@/components/shortcuts/ShortcutsContext'
import { signOutAction } from '@/app/(auth)/signout-action'
import { writeRecent } from '@/lib/cmdk/recents'

// jsdom has no layout: offsetParent is always null (use-focus-trap's visibility
// filter) and getClientRects is always empty (focus-fallback's). Stub both, the
// way the existing focus-trap tests do; `hidden` lets a case hide one element.
const offsetDesc = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'offsetParent')
const scrollDesc = Object.getOwnPropertyDescriptor(Element.prototype, 'scrollIntoView')
let hidden: Set<Element>
beforeAll(() => {
  Object.defineProperty(HTMLElement.prototype, 'offsetParent', { configurable: true, get() { return this.parentNode } })
})
afterAll(() => { if (offsetDesc) Object.defineProperty(HTMLElement.prototype, 'offsetParent', offsetDesc) })
beforeEach(() => {
  hidden = new Set()
  nav.push.mockReset()
  localStorage.clear() // recents would list a page twice
  // cmdk scrolls the selected item into view; jsdom has no layout.
  Object.defineProperty(Element.prototype, 'scrollIntoView', { configurable: true, writable: true, value: vi.fn() })
  vi.spyOn(Element.prototype, 'getClientRects').mockImplementation(function (this: Element) {
    return (hidden.has(this) ? [] : [{}]) as unknown as DOMRectList
  })
})
afterEach(() => {
  cleanup(); vi.restoreAllMocks(); document.body.innerHTML = ''
  if (scrollDesc) Object.defineProperty(Element.prototype, 'scrollIntoView', scrollDesc)
  else delete (Element.prototype as { scrollIntoView?: unknown }).scrollIntoView
})

// The opener sits on the "old page": React removes it, the way a committed navigation does.
let removeOpener: () => void = () => {}
function Opener() {
  const [gone, setGone] = useState(false)
  removeOpener = () => setGone(true)
  return gone ? null : <button id="opener" type="button">opener</button>
}

let captured: ReturnType<typeof useCmdK> | null = null
function Capture() { captured = useCmdK(); return null }

function setup(pages: ReadonlyArray<PalettePage> = [], commands: ReadonlyArray<PaletteCommand> = []) {
  return render(
    <ShortcutsProvider>
      <MobileNavProvider>
        <CmdKProvider pages={pages} commands={commands} userId="u1" entitySearch={false}>
          <Capture />
          <MobileNavTrigger />
          <SidebarShell>
            <a href="/x">drawer link</a>
          </SidebarShell>
          <Opener />
          <main id="main-content" tabIndex={-1} />
          <CmdKDialog />
        </CmdKProvider>
      </MobileNavProvider>
    </ShortcutsProvider>,
  )
}

const palette = () => document.querySelector('[data-slot="dialog-content"]') as HTMLElement | null
// Radix aria-hides everything outside the open palette, so role queries need hidden:true.
const hamburger = () => screen.getByRole('button', { name: 'Open navigation', hidden: true })
const mainContent = () => document.getElementById('main-content')!
const cmdK = () => fireEvent.keyDown(window, { key: 'k', metaKey: true })
const helpOpen = () => document.getElementById('keyboard-shortcut-help-title')

async function paletteGone() {
  await waitFor(() => expect(palette()).toBeNull())
}

describe('CmdKProvider focus ownership', () => {
  it('1. returns focus to the element that was focused when it opened', async () => {
    setup()
    const opener = document.getElementById('opener')!
    opener.focus()
    cmdK()
    await waitFor(() => expect(palette()).not.toBeNull())
    expect(palette()!.contains(document.activeElement)).toBe(true)
    fireEvent.keyDown(document.activeElement!, { key: 'Escape' })
    await paletteGone()
    await waitFor(() => expect(document.activeElement).toBe(opener))
  })

  it('1b. onCloseAutoFocus cancels Radix\'s own (trigger-less) focus handling', async () => {
    setup()
    const e = new Event('focusScope.autoFocusOnUnmount', { cancelable: true })
    await act(async () => { captured!.onCloseAutoFocus(e) })
    expect(e.defaultPrevented).toBe(true)
  })

  it('2. falls back to #main-content when nothing was focused', async () => {
    setup()
    expect(document.activeElement).toBe(document.body)
    cmdK()
    await waitFor(() => expect(palette()).not.toBeNull())
    fireEvent.keyDown(document.activeElement!, { key: 'Escape' })
    await paletteGone()
    await waitFor(() => expect(document.activeElement).toBe(mainContent()))
  })

  it('3. opening over the phone drawer closes it first; Tab stays in the palette; Escape returns to the hamburger', async () => {
    setup()
    fireEvent.click(hamburger())
    expect(screen.getByRole('dialog', { name: 'Navigation' })).toBeTruthy()
    cmdK()
    await waitFor(() => expect(palette()).not.toBeNull())
    // Radix aria-hides the drawer while the palette is open, so a plain role query
    // would pass vacuously: look through aria-hidden and check the drawer itself.
    expect(screen.queryByRole('dialog', { name: 'Navigation', hidden: true })).toBeNull()
    expect(document.getElementById('mobile-nav-drawer')!.getAttribute('role')).toBeNull()
    const p = palette()!
    expect(p.contains(document.activeElement)).toBe(true)
    // Tab / Shift+Tab from the last / first tabbable must wrap INSIDE the palette
    // (a drawer trap still on the stack would yank focus back into the drawer).
    const tabbables = Array.from(p.querySelectorAll<HTMLElement>('input, button'))
    const first = tabbables[0]
    const last = tabbables[tabbables.length - 1]
    last.focus()
    fireEvent.keyDown(last, { key: 'Tab' })
    expect(document.activeElement).toBe(first)
    first.focus()
    fireEvent.keyDown(first, { key: 'Tab', shiftKey: true })
    expect(document.activeElement).toBe(last)
    fireEvent.keyDown(document.activeElement!, { key: 'Escape' })
    await paletteGone()
    await waitFor(() => expect(document.activeElement).toBe(hamburger()))
  })

  it('4. when the hamburger cannot take focus (hidden past md), Escape lands on #main-content', async () => {
    setup()
    fireEvent.click(hamburger())
    cmdK()
    await waitFor(() => expect(palette()).not.toBeNull())
    // The opener must have been recorded (else null also lands on #main-content).
    expect(captured!.takeReturnFocus()).toBe(hamburger())
    hidden.add(hamburger())
    fireEvent.keyDown(document.activeElement!, { key: 'Escape' })
    await paletteGone()
    await waitFor(() => expect(document.activeElement).toBe(mainContent()))
  })

  it('5. does not open over the shortcut help, and leaves the event alone', async () => {
    setup()
    fireEvent.keyDown(document.body, { key: '?' })
    expect(helpOpen()).toBeTruthy()
    const ev = new KeyboardEvent('keydown', { key: 'k', metaKey: true, cancelable: true })
    await act(async () => { window.dispatchEvent(ev) })
    expect(palette()).toBeNull()
    expect(ev.defaultPrevented).toBe(false)
  })

  it('6. `?` with focus on the palette\'s close button does not open help underneath it', async () => {
    setup()
    cmdK()
    await waitFor(() => expect(palette()).not.toBeNull())
    const close = palette()!.querySelector<HTMLElement>('[data-slot="dialog-close"]')!
    close.focus()
    fireEvent.keyDown(close, { key: '?' })
    await act(async () => {})
    expect(helpOpen()).toBeNull()
  })

  it('7b. after the poll opened and the user closed the palette, no stale poll reopens it', async () => {
    setup()
    fireEvent.click(hamburger())
    cmdK()
    await waitFor(() => expect(palette()).not.toBeNull())
    cmdK()
    await paletteGone()
    await act(async () => { await new Promise((r) => setTimeout(r, 1100)) })
    expect(palette()).toBeNull()
  })

  it('7. a second Cmd-K toggles the palette closed', async () => {
    setup()
    cmdK()
    await waitFor(() => expect(palette()).not.toBeNull())
    cmdK()
    await paletteGone()
  })

  it('suppressCloseFocus skips the restore once, then the next close restores again', async () => {
    setup()
    const opener = document.getElementById('opener')!
    opener.focus()
    cmdK()
    await waitFor(() => expect(palette()).not.toBeNull())
    await act(async () => { captured!.suppressCloseFocus() })
    fireEvent.keyDown(document.activeElement!, { key: 'Escape' })
    await paletteGone()
    await act(async () => { await new Promise((r) => setTimeout(r, 30)) })
    expect(document.activeElement).not.toBe(opener)

    opener.focus()
    cmdK()
    await waitFor(() => expect(palette()).not.toBeNull())
    fireEvent.keyDown(document.activeElement!, { key: 'Escape' })
    await paletteGone()
    await waitFor(() => expect(document.activeElement).toBe(opener))
  })

  it('takeReturnFocus exposes the recorded opener', async () => {
    setup()
    const opener = document.getElementById('opener')!
    opener.focus()
    cmdK()
    await waitFor(() => expect(palette()).not.toBeNull())
    expect(captured!.takeReturnFocus()).toBe(opener)
  })

  it('requestOpen refuses (returns false) while another focus trap is active', async () => {
    setup()
    fireEvent.keyDown(document.body, { key: '?' })
    let ok: boolean | undefined
    await act(async () => { ok = captured!.requestOpen() })
    expect(ok).toBe(false)
  })
})

describe('CmdKProvider close focus for picks (Codex P2)', () => {
  const settings: PalettePage = { label: 'Settings', href: '/dashboard/settings', sectionKey: null }

  async function openPalette() {
    const opener = document.getElementById('opener')!
    opener.focus()
    cmdK()
    await waitFor(() => expect(palette()).not.toBeNull())
    return opener
  }
  function commandMode() {
    fireEvent.change(palette()!.querySelector('input')!, { target: { value: '>' } })
  }

  it('a page pick whose navigation is slow lands on #main-content, not on an opener the navigation removes', async () => {
    // The old page (and its opener) stay mounted while the new route loads, and
    // are removed only once it commits, well after the palette's exit animation.
    nav.push.mockImplementation(() => { setTimeout(async () => { await act(async () => { removeOpener() }) }, 300) })
    setup([settings])
    await openPalette()
    fireEvent.click(await screen.findByText('Settings'))
    expect(nav.push).toHaveBeenCalledWith('/dashboard/settings')
    await paletteGone()
    // Focus must already be somewhere that survives the navigation.
    await waitFor(() => expect(document.activeElement).toBe(mainContent()))
    await waitFor(() => expect(document.getElementById('opener')).toBeNull())
    expect(document.activeElement).toBe(mainContent())
  })

  it('an href-only command also lands on #main-content', async () => {
    setup([], [{ id: 'gm.file', label: 'File guard movement', kind: 'write', href: '/dashboard/movements/new' }])
    const opener = await openPalette()
    commandMode()
    fireEvent.click(await screen.findByText('File guard movement'))
    expect(nav.push).toHaveBeenCalledWith('/dashboard/movements/new')
    await paletteGone()
    await waitFor(() => expect(document.activeElement).toBe(mainContent()))
    expect(document.activeElement).not.toBe(opener)
  })

  it('a pick from the Recents group (a page recent) also lands on #main-content', async () => {
    writeRecent('u1', { kind: 'page', id: settings.href, timestamp: 1 })
    nav.push.mockImplementation(() => { setTimeout(async () => { await act(async () => { removeOpener() }) }, 300) })
    setup([settings])
    await openPalette()
    // One in Recent (rendered first), one in Pages: prove the recent exists, then pick it.
    const hits = await screen.findAllByText('Settings')
    expect(hits).toHaveLength(2)
    fireEvent.click(hits[0])
    expect(nav.push).toHaveBeenCalledWith('/dashboard/settings')
    await paletteGone()
    await waitFor(() => expect(document.activeElement).toBe(mainContent()))
    await waitFor(() => expect(document.getElementById('opener')).toBeNull())
    expect(document.activeElement).toBe(mainContent())
  })

  it('Escape still returns to the opener', async () => {
    setup([settings])
    const opener = await openPalette()
    fireEvent.keyDown(document.activeElement!, { key: 'Escape' })
    await paletteGone()
    await waitFor(() => expect(document.activeElement).toBe(opener))
    expect(nav.push).not.toHaveBeenCalled()
  })

  it('an action command (sign-out) still returns to the opener', async () => {
    setup([], [{ id: 'auth.sign-out', label: 'Sign out', kind: 'account' }])
    const opener = await openPalette()
    commandMode()
    fireEvent.click(await screen.findByText('Sign out'))
    await paletteGone()
    await waitFor(() => expect(signOutAction).toHaveBeenCalled())
    await waitFor(() => expect(document.activeElement).toBe(opener))
    expect(nav.push).not.toHaveBeenCalled()
  })

  it('the main-content target is one-shot: a later Escape dismissal returns to the opener', async () => {
    setup([settings])
    const opener = await openPalette()
    fireEvent.click(await screen.findByText('Settings'))
    await paletteGone()
    await waitFor(() => expect(document.activeElement).toBe(mainContent()))
    opener.focus()
    cmdK()
    await waitFor(() => expect(palette()).not.toBeNull())
    fireEvent.keyDown(document.activeElement!, { key: 'Escape' })
    await paletteGone()
    await waitFor(() => expect(document.activeElement).toBe(opener))
  })
})

// A drawer trap that never releases: no MobileNavProvider, so the provider's
// setDrawerOpen(false) is a no-op and the trap stays on the stack.
function StuckDrawer() {
  const ref = useRef<HTMLDivElement>(null)
  useFocusTrap(true, ref)
  return (
    <div id="mobile-nav-drawer" ref={ref}>
      <a href="/x">drawer link</a>
    </div>
  )
}

function setupStuck() {
  return render(
    <ShortcutsProvider>
      <CmdKProvider pages={[]} commands={[]} userId="u1" entitySearch={false}>
        <Capture />
        <StuckDrawer />
        <main id="main-content" tabIndex={-1} />
        <CmdKDialog />
      </CmdKProvider>
    </ShortcutsProvider>,
  )
}

describe('CmdKProvider drawer-release poll (§2.3a)', () => {
  beforeEach(() => { vi.useFakeTimers() })
  afterEach(() => { vi.useRealTimers() })

  it('P1. gives up at the 1 s cap instead of opening over a live drawer trap', async () => {
    setupStuck()
    const base = vi.getTimerCount()
    await act(async () => { cmdK() })
    expect(vi.getTimerCount()).toBe(base + 1)
    await act(async () => { vi.advanceTimersByTime(1100) })
    expect(palette()).toBeNull()
    expect(vi.getTimerCount()).toBeLessThanOrEqual(base)
  })

  it('P2. a second Cmd-K while the poll is pending cancels it (toggle); the stale poll never opens', async () => {
    setupStuck()
    const base = vi.getTimerCount()
    const clear = vi.spyOn(window, 'clearTimeout')
    await act(async () => { cmdK() })
    expect(vi.getTimerCount()).toBe(base + 1)
    await act(async () => { cmdK() })
    expect(clear).toHaveBeenCalled()
    expect(vi.getTimerCount()).toBeLessThanOrEqual(base)
    await act(async () => { vi.advanceTimersByTime(1100) })
    expect(palette()).toBeNull()
  })

  it('P3. requestOpen() cancels a pending poll before starting its own (one poll, not two)', async () => {
    setupStuck()
    const base = vi.getTimerCount()
    await act(async () => { captured!.requestOpen() })
    expect(vi.getTimerCount()).toBe(base + 1)
    await act(async () => { captured!.requestOpen() })
    expect(vi.getTimerCount()).toBe(base + 1)
  })

  it('P5. unmounting during a pending poll clears the timer (no state update after unmount)', async () => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => {})
    const view = setupStuck()
    const base = vi.getTimerCount()
    await act(async () => { cmdK() })
    expect(vi.getTimerCount()).toBe(base + 1)
    view.unmount()
    expect(vi.getTimerCount()).toBeLessThan(base + 1)
    await act(async () => { vi.advanceTimersByTime(1100) })
    expect(err).not.toHaveBeenCalled()
  })
})
