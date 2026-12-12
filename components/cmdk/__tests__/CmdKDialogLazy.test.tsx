/**
 * @vitest-environment jsdom
 */
// CmdKDialogLazy on top of LazyDialog: the palette chunk is held back by a gate (the
// mocked CmdKDialog suspends until released) to observe the loading shell, the
// provider's focus ownership, the ⌘K / mobile-trigger / drawer entry points and the
// the failed-load frame. The real CmdKDialog runs once the gate is open.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { use } from 'react'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { deferred } from '@/__tests__/helpers/confirm-dialog'

const state = vi.hoisted(() => ({
  evaluated: 0, // times the CmdKDialog MODULE was evaluated (= its chunk fetched)
  gate: null as null | Promise<void>,
  failNext: false,
  loads: 0, // times the loader reached the module (each import() that resolved the export)
}))

vi.mock('next/navigation', () => ({ usePathname: () => '/dashboard', useRouter: () => ({ push: vi.fn() }), useSearchParams: () => new URLSearchParams() }))
vi.mock('@/components/nav/FavouritesProvider', () => ({ useOptionalFavourites: () => null }))
vi.mock('@/lib/employee-search', () => ({ searchEmployees: vi.fn(async () => []) }))
vi.mock('@/lib/detachment-search', () => ({ searchDetachments: vi.fn(async () => []) }))
vi.mock('@/app/(auth)/signout-action', () => ({ signOutAction: vi.fn(async () => {}) }))
vi.mock('sonner', () => ({ toast: { error: vi.fn(), warning: vi.fn() } }))
vi.mock('@/lib/monitoring/sentry-lazy', () => ({ captureExceptionLazy: vi.fn(async () => {}) }))

vi.mock('../CmdKDialog', async () => {
  state.evaluated += 1
  const real = await vi.importActual<typeof import('../CmdKDialog')>('../CmdKDialog')
  function Gated() {
    if (state.gate) use(state.gate)
    return <real.CmdKDialog />
  }
  return {
    // A getter, so one load can be made to fail the way a dropped chunk fetch does.
    get CmdKDialog() {
      state.loads += 1
      if (state.failNext) {
        state.failNext = false
        throw new Error('Failed to load chunk /_next/static/chunks/cmdk.js')
      }
      return Gated
    },
  }
})

import { CmdKDialogLazy } from '../CmdKDialogLazy'
import { CmdKProvider, useCmdK } from '../CmdKProvider'
import SidebarShell from '@/components/nav/SidebarShell'
import ShellTopBar from '@/components/nav/ShellTopBar'
import { MobileNavProvider } from '@/components/nav/MobileNavContext'
import { ShortcutsProvider } from '@/components/shortcuts/ShortcutsContext'
import { CHUNK_RELOAD_KEY } from '@/lib/chunk-error'

// jsdom has no layout; stub what use-focus-trap / focus-fallback read (as
// CmdKProvider.focus.test does).
const offsetDesc = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'offsetParent')
const scrollDesc = Object.getOwnPropertyDescriptor(Element.prototype, 'scrollIntoView')
beforeAll(() => {
  Object.defineProperty(HTMLElement.prototype, 'offsetParent', { configurable: true, get() { return this.parentNode } })
})
afterAll(() => { if (offsetDesc) Object.defineProperty(HTMLElement.prototype, 'offsetParent', offsetDesc) })
beforeEach(() => {
  state.gate = null
  state.failNext = false
  state.loads = 0
  localStorage.clear()
  sessionStorage.clear()
  Object.defineProperty(Element.prototype, 'scrollIntoView', { configurable: true, writable: true, value: vi.fn() })
  vi.spyOn(Element.prototype, 'getClientRects').mockImplementation(() => [{}] as unknown as DOMRectList)
  vi.spyOn(console, 'error').mockImplementation(() => {})
})
afterEach(async () => {
  cleanup()
  // Radix fires its close auto-focus from a 0ms timer AFTER unmount; let it land on
  // this test's DOM before the next test mounts its own #main-content.
  await new Promise((r) => setTimeout(r, 5))
  vi.restoreAllMocks(); document.body.innerHTML = ''
  if (scrollDesc) Object.defineProperty(Element.prototype, 'scrollIntoView', scrollDesc)
  else delete (Element.prototype as { scrollIntoView?: unknown }).scrollIntoView
})

let captured: ReturnType<typeof useCmdK> | null = null
function Capture() { captured = useCmdK(); return null }

function setup(entitySearch = false) {
  return render(
    <ShortcutsProvider>
      <MobileNavProvider>
        <CmdKProvider pages={[]} commands={[]} userId="u1" entitySearch={entitySearch}>
          <Capture />
          <ShellTopBar hasBell={false} bell={null} />
          <SidebarShell><a href="/x">drawer link</a></SidebarShell>
          <button id="opener" type="button">opener</button>
          <main id="main-content" tabIndex={-1} />
          <CmdKDialogLazy />
        </CmdKProvider>
      </MobileNavProvider>
    </ShortcutsProvider>,
  )
}

const cmdK = () => fireEvent.keyDown(window, { key: 'k', metaKey: true })
const shell = () => screen.queryByRole('dialog', { name: 'Command palette', hidden: true })
const busyShell = () => document.querySelector('[data-slot="dialog-content"][aria-busy="true"]') as HTMLElement | null
const palette = () => document.querySelector('[data-slot="dialog-content"]:not([aria-busy])') as HTMLElement | null
const hamburger = () => screen.getByRole('button', { name: 'Open navigation', hidden: true })
const mainContent = () => document.getElementById('main-content')!

describe('CmdKDialogLazy', () => {
  // Keep FIRST: the module is evaluated once per file, so the count is only
  // meaningful before any test has opened the palette.
  it('renders nothing and never fetches the palette while it has never been opened', () => {
    setup()
    expect(busyShell()).toBeNull()
    expect(palette()).toBeNull()
    expect(state.evaluated).toBe(0)
  })

  it('⌘K shows a modal shell while the palette loads, then the palette', async () => {
    const gate = deferred<void>()
    state.gate = gate.promise
    setup()
    document.getElementById('opener')!.focus()
    cmdK()
    expect(busyShell()).not.toBeNull()
    expect(shell()).toHaveAttribute('aria-busy', 'true')
    await act(async () => { gate.resolve() })
    await waitFor(() => expect(palette()).not.toBeNull())
    expect(busyShell()).toBeNull()
    expect(palette()!.contains(document.activeElement)).toBe(true)
    expect(state.evaluated).toBe(1)
  })

  it('works for a non-admin and for an admin (entity search) alike', async () => {
    for (const entitySearch of [false, true]) {
      setup(entitySearch)
      cmdK()
      await waitFor(() => expect(palette()).not.toBeNull())
      cmdK()
      await waitFor(() => expect(palette()).toBeNull())
      cleanup()
    }
  })

  it('Escape while loading: shell gone, provider closed, focus on the provider return target, later resolve mounts closed', async () => {
    const gate = deferred<void>()
    state.gate = gate.promise
    setup()
    const opener = document.getElementById('opener')!
    opener.focus()
    cmdK()
    expect(busyShell()).not.toBeNull()
    fireEvent.keyDown(document.activeElement!, { key: 'Escape' })
    expect(busyShell()).toBeNull()
    expect(captured!.open).toBe(false)
    expect(document.activeElement).toBe(opener)

    await act(async () => { gate.resolve() })
    expect(palette()).toBeNull()
    expect(busyShell()).toBeNull()
  })

  it('Escape while loading with nothing focused lands on #main-content (the provider fallback)', async () => {
    const gate = deferred<void>()
    state.gate = gate.promise
    setup()
    expect(document.activeElement).toBe(document.body)
    cmdK()
    fireEvent.keyDown(document.activeElement!, { key: 'Escape' })
    expect(document.activeElement).toBe(mainContent())
  })

  it('a second ⌘K while the shell is up toggles it closed, and ⌘K opens again (the shell does not block reopening)', async () => {
    const gate = deferred<void>()
    state.gate = gate.promise
    setup()
    cmdK()
    expect(busyShell()).not.toBeNull()
    cmdK()
    expect(busyShell()).toBeNull()
    expect(captured!.open).toBe(false)
    cmdK()
    expect(busyShell()).not.toBeNull()
    expect(captured!.open).toBe(true)
    await act(async () => { gate.resolve() })
    await waitFor(() => expect(palette()).not.toBeNull())
  })

  it('the top-bar Search button opens through the shell', async () => {
    const gate = deferred<void>()
    state.gate = gate.promise
    setup()
    fireEvent.click(screen.getByRole('button', { name: 'Search' }))
    expect(busyShell()).not.toBeNull()
    await act(async () => { gate.resolve() })
    await waitFor(() => expect(palette()).not.toBeNull())
  })

  it('opening over the phone drawer: the drawer closes, the shell shows, Escape returns focus to the hamburger', async () => {
    const gate = deferred<void>()
    state.gate = gate.promise
    setup()
    fireEvent.click(hamburger())
    expect(screen.getByRole('dialog', { name: 'Navigation' })).toBeTruthy()
    cmdK()
    await waitFor(() => expect(busyShell()).not.toBeNull())
    expect(document.getElementById('mobile-nav-drawer')!.getAttribute('role')).toBeNull()
    expect(captured!.takeReturnFocus()).toBe(hamburger())
    // The shell is mounted by the provider's drawer-release timer, outside act(), so React flushes its
    // passive effects (the shell's window Escape listener) on a later tick than the DOM insertion waitFor
    // saw. Flush them before pressing Escape, or the key lands on no listener (CI-only flake, ~1 in 7 here).
    await act(async () => {})
    fireEvent.keyDown(document.activeElement!, { key: 'Escape' })
    expect(busyShell()).toBeNull()
    await waitFor(() => expect(document.activeElement).toBe(hamburger()))
  })

  it('after a failed load, reopening shows the error frame again and does not load again (no in-place retry)', async () => {
    sessionStorage.setItem(CHUNK_RELOAD_KEY, String(Date.now())) // 'connection' mode
    state.failNext = true
    setup()
    document.getElementById('opener')!.focus()
    cmdK()
    // (The loading shell has its own Cancel, so wait for the error frame first.)
    expect(await screen.findByRole('button', { name: 'Reload page' })).toBeInTheDocument()
    const cancel = screen.getByRole('button', { name: 'Cancel' })
    expect(screen.queryByRole('button', { name: 'Try again' })).toBeNull()
    fireEvent.click(cancel)
    expect(captured!.open).toBe(false)
    expect(shell()).toBeNull()

    cmdK()
    expect(screen.getByRole('button', { name: 'Reload page' })).toBeInTheDocument()
    expect(state.loads).toBe(1)
  })
})
