/**
 * @vitest-environment jsdom
 *
 * The palette's unpin UI: ⌘⌫ / Ctrl+⌫ on a highlighted pinned row, the
 * presentational star icon, the footer hint + button, the a11y wiring, and the
 * router.refresh on the server-rendered pin consumers. The provider's own
 * protocol (pending / generation / rollback) is covered in
 * CmdKProvider.pinned.test.tsx; here `unpinDetachment` is the mocked seam.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { stubPing, settleProbes, resetSafeRefresh } from '@/__tests__/helpers/safe-refresh'

type Site = { id: string; name: string; city: string | null; area: string | null; client_name: string | null }
const site = (id: string, over: Partial<Site> = {}): Site =>
  ({ id, name: `Site ${id}`, city: null, area: null, client_name: null, ...over })

const m = vi.hoisted(() => ({
  get: vi.fn(),
  unpin: vi.fn(),
  push: vi.fn(),
  refresh: vi.fn(),
  pathname: '/dashboard',
  router: {} as { push: unknown; refresh: unknown },
}))
m.router = { push: m.push, refresh: m.refresh }
vi.mock('next/navigation', () => ({ useRouter: () => m.router, usePathname: () => m.pathname }))
vi.mock('../useCommandActions', () => ({ useCommandActions: () => ({}), useCommandAvailable: () => () => true }))
vi.mock('@/lib/employee-search', () => ({ searchEmployees: vi.fn(async () => []) }))
vi.mock('@/lib/detachment-search', () => ({ searchDetachments: vi.fn(async () => []) }))
vi.mock('@/lib/dashboard/actions/my-sites', () => ({ getPinnedDetachments: m.get, unpinDetachment: m.unpin }))
vi.mock('sonner', () => ({ toast: { error: vi.fn(), warning: vi.fn(), dismiss: vi.fn() } }))

import { CmdKProvider, useCmdK } from '../CmdKProvider'
import { CmdKDialog } from '../CmdKDialog'
import { MobileNavProvider } from '@/components/nav/MobileNavContext'
import { ShortcutsProvider } from '@/components/shortcuts/ShortcutsContext'
import { writeRecent } from '@/lib/cmdk/recents'

const PAGES = [{ href: '/dashboard/admin/clients', label: 'Clients', sectionKey: null }]
const HINT = 'Press Command or Control plus Backspace to unpin.'

function deferred<T>() {
  let resolve!: (v: T) => void
  const promise = new Promise<T>((res) => { resolve = res })
  return { promise, resolve }
}

let ctx: ReturnType<typeof useCmdK>
function Capture() { ctx = useCmdK(); return null }

function ui(entitySearch = true) {
  return (
    <ShortcutsProvider>
      <MobileNavProvider>
        <CmdKProvider userId="u1" entitySearch={entitySearch} pages={PAGES} commands={[]}>
          <Capture />
          <CmdKDialog />
        </CmdKProvider>
      </MobileNavProvider>
    </ShortcutsProvider>
  )
}

const offsetDesc = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'offsetParent')
beforeAll(() => {
  // use-focus-trap filters on offsetParent; jsdom has no layout.
  Object.defineProperty(HTMLElement.prototype, 'offsetParent', { configurable: true, get() { return this.parentNode } })
})
afterAll(() => { if (offsetDesc) Object.defineProperty(HTMLElement.prototype, 'offsetParent', offsetDesc) })

/** What unpinDetachment resolves with: the server's remaining list. */
let serverPins: string[]
beforeEach(() => {
  Element.prototype.scrollIntoView = vi.fn()
  localStorage.clear()
  m.push.mockReset()
  m.refresh.mockReset()
  stubPing() // the page-behind repaint goes through useSafeRefresh: the probe answers first
  m.pathname = '/dashboard'
  // The footer hint prints ⌘ on Apple devices and Ctrl elsewhere (jsdom is neither): pose as a Mac.
  Object.defineProperty(window.navigator, 'platform', { value: 'MacIntel', configurable: true })
  serverPins = ['d1', 'd2']
  m.get.mockReset().mockImplementation(async () => serverPins.map((id) => site(id)))
  m.unpin.mockReset().mockImplementation(async (id: string) => {
    serverPins = serverPins.filter((p) => p !== id)
    return { ok: true, pinned: serverPins }
  })
})
afterEach(() => { cleanup(); resetSafeRefresh(); vi.unstubAllGlobals(); document.body.innerHTML = ''; delete (window.navigator as { platform?: string }).platform })

async function openPalette(entitySearch = true) {
  render(ui(entitySearch))
  await act(async () => { ctx.setOpen(true) })
  await act(async () => { await Promise.resolve(); await Promise.resolve() })
}

const input = () => document.querySelector<HTMLInputElement>('[cmdk-input]')!
const selectedRow = () => document.querySelector<HTMLElement>('[cmdk-item][data-selected="true"]')
const selectedValue = () => selectedRow()?.getAttribute('data-value') ?? null
const rowFor = (id: string) => document.querySelector<HTMLElement>(`[data-pin-id="${id}"]`)!
const icon = (id: string) => rowFor(id).querySelector<HTMLElement>('[data-pin-unpin-icon]')!
const footerButton = () => screen.queryByRole('button', { name: /^Unpin |^Unpinning…/, hidden: true })
const unpinKey = (init: KeyboardEventInit = {}) =>
  fireEvent.keyDown(input(), { key: 'Backspace', metaKey: true, ...init })
const down = () => fireEvent.keyDown(input(), { key: 'ArrowDown' })
const up = () => fireEvent.keyDown(input(), { key: 'ArrowUp' })
const order = () => Array.from(document.querySelectorAll('[cmdk-item]')).map((e) => e.getAttribute('data-value')!)
/** Move the highlight to the row with this cmdk value, from wherever it is
 *  (a late Pinned group claims it — CmdKDialog.pinned-highlight.test.tsx). */
function highlight(value: string) {
  const to = order().indexOf(value)
  expect(to).toBeGreaterThanOrEqual(0)
  for (let i = 0; i < 20 && selectedValue() !== value; i++) {
    if (order().indexOf(selectedValue()!) < to) down(); else up()
  }
  expect(selectedValue()).toBe(value)
}

describe('⌘⌫ / Ctrl+⌫ on a highlighted pinned row', () => {
  it('Cmd+Backspace unpins the highlighted pinned row exactly once', async () => {
    await openPalette()
    highlight('pinned-d1')
    const notPrevented = unpinKey()
    expect(notPrevented).toBe(false) // preventDefault: the input must not also delete text
    expect(m.unpin).toHaveBeenCalledTimes(1)
    expect(m.unpin).toHaveBeenCalledWith('d1')
  })

  it('Ctrl+Backspace unpins the highlighted pinned row exactly once', async () => {
    await openPalette()
    highlight('pinned-d2')
    fireEvent.keyDown(input(), { key: 'Backspace', ctrlKey: true })
    expect(m.unpin).toHaveBeenCalledTimes(1)
    expect(m.unpin).toHaveBeenCalledWith('d2')
  })

  it('plain Backspace does nothing and stays default (the input keeps editing)', async () => {
    await openPalette()
    highlight('pinned-d1')
    const notPrevented = fireEvent.keyDown(input(), { key: 'Backspace' })
    expect(notPrevented).toBe(true)
    expect(m.unpin).not.toHaveBeenCalled()
  })

  it('ignores a held key (e.repeat) but still blocks the input edit', async () => {
    await openPalette()
    highlight('pinned-d1')
    expect(unpinKey({ repeat: true })).toBe(false)
    expect(m.unpin).not.toHaveBeenCalled()
  })

  it('never sends a second unpin for a site whose write is pending (the highlight moves on)', async () => {
    const d = deferred<{ ok: true; pinned: string[] }>()
    m.unpin.mockReset().mockImplementation(() => d.promise)
    await openPalette()
    highlight('pinned-d1')
    unpinKey()
    expect(m.unpin.mock.calls).toEqual([['d1']])
    expect(selectedValue()).toBe('pinned-d2') // d1 left the list at once
    unpinKey() // a second press acts on the NEW highlight, not on d1 again
    // ...and writes are serialized: d2's call goes out once d1's has settled.
    expect(m.unpin.mock.calls).toEqual([['d1']])
    expect(document.querySelector('[data-pin-id="d2"]')).toBeNull() // hidden at once all the same
    await act(async () => { d.resolve({ ok: true, pinned: ['d2'] }) })
    expect(m.unpin.mock.calls).toEqual([['d1'], ['d2']])
  })

  it('does nothing when a non-pinned row is highlighted (page, recent, "+N more")', async () => {
    writeRecent('u1', {
      kind: 'detachment', id: 'd1', label: 'Site d1', href: '/dashboard/admin/clients/detachments/d1', timestamp: 2,
    })
    serverPins = ['d1', 'd2', 'd3', 'd4', 'd5', 'd6']
    await openPalette()
    const others = order().filter((v) => !/^pinned-d\d$/.test(v))
    // "+1 more", the Recent copy of d1, and the page are all in the list.
    expect(others).toContain('pinned-view-all')
    expect(others.some((v) => v.startsWith('detachment-d1-'))).toBe(true)
    expect(others.some((v) => v.startsWith('page-'))).toBe(true)
    for (const v of others) {
      highlight(v)
      expect(unpinKey()).toBe(true) // not handled: not prevented either
    }
    expect(m.unpin).not.toHaveBeenCalled()
  })

  it('the same site in Recent highlighted: the shortcut does NOT unpin it', async () => {
    writeRecent('u1', {
      kind: 'detachment', id: 'd1', label: 'Site d1', href: '/dashboard/admin/clients/detachments/d1', timestamp: 2,
    })
    await openPalette()
    highlight(order().find((v) => v.startsWith('detachment-d1-'))!)
    unpinKey()
    expect(m.unpin).not.toHaveBeenCalled()
  })

  it('Enter on a highlighted pinned row navigates only (no unpin)', async () => {
    await openPalette()
    highlight('pinned-d1')
    fireEvent.keyDown(input(), { key: 'Enter' })
    expect(m.push).toHaveBeenCalledWith('/dashboard/admin/clients/detachments/d1')
    expect(m.unpin).not.toHaveBeenCalled()
  })

  it('does not touch the shortcut when a non-admin palette has focus', async () => {
    await openPalette(false)
    expect(document.querySelector('[data-pin-id]')).toBeNull()
    expect(unpinKey()).toBe(true)
    expect(m.unpin).not.toHaveBeenCalled()
  })
})

describe('the star icon (mouse / touch)', () => {
  it('is presentational: hidden from AT, not focusable, titled, with a 44px phone hit area', async () => {
    await openPalette()
    const el = icon('d1')
    expect(el.getAttribute('role')).toBe('presentation')
    expect(el.getAttribute('aria-hidden')).toBe('true')
    expect(el.getAttribute('title')).toBe('Unpin from My Sites')
    expect(el.hasAttribute('tabindex')).toBe(false)
    expect(el.className).toContain('min-h-[44px]')
    // no focusable child anywhere inside an option
    expect(document.querySelectorAll('[cmdk-item] button, [cmdk-item] a, [cmdk-item] [tabindex]')).toHaveLength(0)
  })

  it('click unpins and does NOT navigate', async () => {
    await openPalette()
    fireEvent.click(icon('d1'))
    expect(m.unpin).toHaveBeenCalledTimes(1)
    expect(m.unpin).toHaveBeenCalledWith('d1')
    expect(m.push).not.toHaveBeenCalled()
  })

  it('pointerdown and mousedown are swallowed (no row select, no focus loss) and do not unpin by themselves', async () => {
    await openPalette()
    expect(fireEvent.pointerDown(icon('d2'))).toBe(false)
    expect(fireEvent.mouseDown(icon('d2'))).toBe(false)
    expect(m.unpin).not.toHaveBeenCalled()
  })

  it('only pinned rows carry one, and a non-admin gets none', async () => {
    writeRecent('u1', {
      kind: 'detachment', id: 'd1', label: 'Site d1', href: '/dashboard/admin/clients/detachments/d1', timestamp: 2,
    })
    await openPalette()
    expect(document.querySelectorAll('[data-pin-unpin-icon]')).toHaveLength(2) // d1 + d2, not the Recent row
    cleanup()
    await openPalette(false)
    expect(document.querySelectorAll('[data-pin-unpin-icon]')).toHaveLength(0)
  })
})

describe('a11y wiring', () => {
  it('pinned rows have aria-keyshortcuts and describe themselves by ONE sr-only node', async () => {
    writeRecent('u1', {
      kind: 'detachment', id: 'd1', label: 'Site d1', href: '/dashboard/admin/clients/detachments/d1', timestamp: 2,
    })
    await openPalette()
    for (const id of ['d1', 'd2']) {
      const row = rowFor(id)
      expect(row.getAttribute('aria-keyshortcuts')).toBe('Meta+Backspace Control+Backspace')
      const hintId = row.getAttribute('aria-describedby')!
      expect(document.getElementById(hintId)!.textContent).toBe(HINT)
    }
    expect(screen.getAllByText(HINT)).toHaveLength(1)
    // Recent / page rows carry neither attribute
    const others = Array.from(document.querySelectorAll('[cmdk-item]:not([data-pin-id])'))
    expect(others.length).toBeGreaterThan(0)
    for (const o of others) {
      expect(o.hasAttribute('aria-keyshortcuts')).toBe(false)
      expect(o.hasAttribute('aria-describedby')).toBe(false)
    }
  })

  it('no hint node when nothing is pinned or for a non-admin', async () => {
    serverPins = []
    await openPalette()
    expect(screen.queryByText(HINT)).toBeNull()
    cleanup()
    serverPins = ['d1']
    await openPalette(false)
    expect(screen.queryByText(HINT)).toBeNull()
  })
})

describe('footer hint + button', () => {
  it('appear only while a pinned row is highlighted', async () => {
    writeRecent('u1', {
      kind: 'detachment', id: 'd1', label: 'Site d1', href: '/dashboard/admin/clients/detachments/d1', timestamp: 2,
    })
    await openPalette()
    highlight('pinned-d1')
    expect(document.body.textContent).toContain('⌘⌫')
    expect(footerButton()!.textContent).toBe('Unpin Site d1')
    highlight(order().find((v) => v.startsWith('detachment-d1-'))!)
    expect(document.body.textContent).not.toContain('⌘⌫')
    expect(footerButton()).toBeNull()
  })

  it('never shows for the "+N more" row or a non-admin', async () => {
    serverPins = ['d1', 'd2', 'd3', 'd4', 'd5', 'd6']
    await openPalette()
    highlight('pinned-view-all')
    expect(footerButton()).toBeNull()
    expect(document.body.textContent).not.toContain('⌘⌫')
    cleanup()
    await openPalette(false)
    expect(footerButton()).toBeNull()
  })

  it('the button is a real focusable <button type=button>, reachable inside the dialog', async () => {
    await openPalette()
    highlight('pinned-d1')
    const b = footerButton() as HTMLButtonElement
    expect(b.tagName).toBe('BUTTON')
    expect(b.type).toBe('button')
    expect(b.closest('[data-slot="dialog-content"]')).not.toBeNull()
    expect(b.closest('[role="listbox"]')).toBeNull()
    b.focus()
    expect(document.activeElement).toBe(b)
  })

  it('the button unpins the highlighted site once and focus returns to the input', async () => {
    await openPalette()
    highlight('pinned-d1')
    const b = footerButton() as HTMLButtonElement
    b.focus()
    await act(async () => { fireEvent.click(b) })
    expect(m.unpin).toHaveBeenCalledTimes(1)
    expect(m.unpin).toHaveBeenCalledWith('d1')
    expect(document.activeElement).toBe(input())
  })

  // cmdk's root onKeyDown preventDefaults Enter and selects the highlighted row;
  // the footer button sits inside <Command>, so it must keep Enter/Space to itself.
  // user-event synthesizes the native click from Enter/Space only when keydown is
  // NOT default-prevented, so these assert BOTH "no navigation" and "activation works".
  it.each([['Enter', '{Enter}'], ['Space', ' ']])(
    '%s on the focused footer button unpins once and does NOT open the highlighted row',
    async (_name, keys) => {
      const user = userEvent.setup()
      await openPalette()
      highlight('pinned-d1')
      const b = footerButton() as HTMLButtonElement
      b.focus()
      expect(document.activeElement).toBe(b)
      await act(async () => { await user.keyboard(keys) })
      expect(m.unpin).toHaveBeenCalledTimes(1)
      expect(m.unpin).toHaveBeenCalledWith('d1')
      expect(m.push).not.toHaveBeenCalled()
      expect(document.querySelector('[cmdk-root]')).not.toBeNull() // palette still open
    },
  )

  it('Enter / Space keydown on the footer button are not default-prevented (native activation survives)', async () => {
    await openPalette()
    highlight('pinned-d1')
    const b = footerButton() as HTMLButtonElement
    expect(fireEvent.keyDown(b, { key: 'Enter' })).toBe(true)
    expect(fireEvent.keyDown(b, { key: ' ' })).toBe(true)
    expect(m.push).not.toHaveBeenCalled()
  })

  it('while the write is pending the row is gone and the button moves to the next site', async () => {
    const d = deferred<{ ok: true; pinned: string[] }>()
    m.unpin.mockReset().mockImplementation(() => d.promise)
    await openPalette()
    highlight('pinned-d1')
    await act(async () => { fireEvent.click(footerButton()!) })
    expect(m.unpin.mock.calls).toEqual([['d1']])
    expect(document.querySelector('[data-pin-id="d1"]')).toBeNull()
    expect(footerButton()!.textContent).toBe('Unpin Site d2')
    await act(async () => { d.resolve({ ok: true, pinned: ['d2'] }) })
  })
})

describe('after the highlighted row is removed', () => {
  it('focus stays in the input and the highlight moves to a remaining row', async () => {
    await openPalette()
    highlight('pinned-d1')
    expect(document.activeElement).toBe(input())
    await act(async () => { unpinKey() })
    await waitFor(() => expect(document.querySelector('[data-pin-id="d1"]')).toBeNull())
    expect(document.activeElement).toBe(input())
    expect(selectedValue()).toBe('pinned-d2')
  })

  it('icon click keeps focus in the input too', async () => {
    await openPalette()
    expect(document.activeElement).toBe(input())
    await act(async () => { fireEvent.click(icon('d2')) })
    await waitFor(() => expect(document.querySelector('[data-pin-id="d2"]')).toBeNull())
    expect(document.activeElement).toBe(input())
  })
})

describe('router.refresh after a palette unpin', () => {
  const consumers = ['/dashboard/admin', '/dashboard/admin/', '/dashboard/admin/clients/detachments']
  const others = [
    '/dashboard',
    '/dashboard/admin/clients/detachments/abc',
    '/dashboard/admin/clients/detachments/map',
    '/dashboard/admin/clients',
    '/dashboard/admin/manhour/dar',
  ]

  it.each(consumers)('refreshes once on a successful unpin at %s', async (path) => {
    m.pathname = path
    await openPalette()
    highlight('pinned-d1')
    await act(async () => { unpinKey() })
    expect(m.unpin).toHaveBeenCalledTimes(1)
    await waitFor(() => expect(m.refresh).toHaveBeenCalledTimes(1))
  })

  it.each(others)('does not refresh at %s', async (path) => {
    m.pathname = path
    await openPalette()
    highlight('pinned-d1')
    await act(async () => { unpinKey() })
    expect(m.unpin).toHaveBeenCalledTimes(1)
    await settleProbes()
    expect(m.refresh).not.toHaveBeenCalled()
  })

  it('does not refresh when the write returns an error, or throws', async () => {
    m.pathname = '/dashboard/admin'
    m.unpin.mockReset().mockResolvedValueOnce({ error: 'nope' }).mockRejectedValueOnce(new Error('boom'))
    await openPalette()
    highlight('pinned-d1')
    await act(async () => { unpinKey() })
    highlight('pinned-d2')
    await act(async () => { unpinKey() })
    expect(m.unpin).toHaveBeenCalledTimes(2)
    await settleProbes()
    expect(m.refresh).not.toHaveBeenCalled()
  })

  it('does not refresh before the write has settled', async () => {
    m.pathname = '/dashboard/admin'
    const d = deferred<{ ok: true; pinned: string[] }>()
    m.unpin.mockReset().mockImplementation(() => d.promise)
    await openPalette()
    highlight('pinned-d1')
    unpinKey()
    await settleProbes()
    expect(m.refresh).not.toHaveBeenCalled()
    await act(async () => { d.resolve({ ok: true, pinned: ['d2'] }) })
    await waitFor(() => expect(m.refresh).toHaveBeenCalledTimes(1))
  })
})
