/**
 * @vitest-environment jsdom
 *
 * Favourite pages in the palette: ⌘D / Ctrl+D on a highlighted page row, the
 * touch-visible row star, the footer button, the this-page commands and the
 * view-as gate. The provider is real; `useOptionalFavourites` is the seam.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, createEvent, fireEvent, render, renderHook, screen, waitFor } from '@testing-library/react'

type Site = { id: string; name: string; city: string | null; area: string | null; client_name: string | null }
const site = (id: string): Site => ({ id, name: `Site ${id}`, city: null, area: null, client_name: null })

const EMPLOYEES = '/dashboard/admin/human-resources/employees'
const DETACHMENTS = '/dashboard/admin/clients/detachments'
const PAGES = [
  { href: EMPLOYEES, label: 'Employees', sectionKey: null },
  { href: DETACHMENTS, label: 'Detachments', sectionKey: null },
]

const m = vi.hoisted(() => ({
  get: vi.fn(),
  unpin: vi.fn(),
  push: vi.fn(),
  refresh: vi.fn(),
  search: vi.fn(),
  fav: {} as Record<string, unknown>,
  pinned: new Set<string>(),
  thisPage: null as null | { href: string; label: string; sectionKey: null },
}))
m.fav = {
  persist: true,
  isPinned: (h: string) => m.pinned.has(h),
  pageFor: () => m.thisPage,
  toggle: vi.fn(),
  favourites: [],
  full: false,
  move: vi.fn(),
  remove: vi.fn(),
}

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: m.push, refresh: m.refresh }),
  usePathname: () => '/dashboard',
  useSearchParams: () => new URLSearchParams(),
}))
vi.mock('@/components/nav/NavGroupMemory', () => ({
  useNavGroupState: () => ({ canCollapse: true, groupCount: 3, savedLabels: [], persist: true }),
  useNavGroupMemory: () => ({ collapseAll: vi.fn(), expandAll: vi.fn() }),
}))
vi.mock('@/components/nav/FavouritesProvider', () => ({ useOptionalFavourites: () => m.fav }))
vi.mock('@/lib/employee-search', () => ({ searchEmployees: (...a: unknown[]) => m.search(...a) }))
vi.mock('@/lib/detachment-search', () => ({ searchDetachments: vi.fn(async () => []) }))
vi.mock('@/lib/dashboard/actions/my-sites', () => ({ getPinnedDetachments: m.get, unpinDetachment: m.unpin }))
vi.mock('sonner', () => ({ toast: { error: vi.fn(), warning: vi.fn() } }))

import { useEffect } from 'react'
import { CmdKProvider, useCmdK } from '../CmdKProvider'
import { CmdKDialog } from '../CmdKDialog'
import { CmdKResults } from '../CmdKResults'
import { FAV_HINT_ID, FAV_HINT_TEXT } from '../CmdKItem'
import { useCommandActions } from '../useCommandActions'
import { Command } from '@/components/ui/command'
import { MobileNavProvider } from '@/components/nav/MobileNavContext'
import { ShortcutsProvider } from '@/components/shortcuts/ShortcutsContext'
import { ADMIN_COMMANDS } from '@/lib/cmdk/commands'
import { writeRecent } from '@/lib/cmdk/recents'
import { TOUCH_HIDDEN } from '@/lib/ui/platform'

const toggle = m.fav.toggle as ReturnType<typeof vi.fn>
const FAV_COMMANDS = ADMIN_COMMANDS.filter((c) => c.id.startsWith('fav.'))

let ctx: ReturnType<typeof useCmdK>
function Capture() { ctx = useCmdK(); return null }

function ui() {
  return (
    <ShortcutsProvider>
      <MobileNavProvider>
        <CmdKProvider userId="u1" entitySearch pages={PAGES} commands={FAV_COMMANDS}>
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

let serverPins: string[]
beforeEach(() => {
  Element.prototype.scrollIntoView = vi.fn()
  localStorage.clear()
  m.push.mockReset()
  m.refresh.mockReset()
  m.search.mockReset().mockResolvedValue([])
  m.unpin.mockReset()
  serverPins = []
  m.get.mockReset().mockImplementation(async () => serverPins.map(site))
  m.pinned = new Set()
  m.thisPage = PAGES[0]
  m.fav.persist = true
  toggle.mockReset()
})
afterEach(() => { cleanup(); document.body.innerHTML = '' })

async function openPalette() {
  render(ui())
  await act(async () => { ctx.setOpen(true) })
  await act(async () => { await Promise.resolve(); await Promise.resolve() })
}

const input = () => document.querySelector<HTMLInputElement>('[cmdk-input]')!
const selectedValue = () => document.querySelector('[cmdk-item][data-selected="true"]')?.getAttribute('data-value') ?? null
const order = () => Array.from(document.querySelectorAll('[cmdk-item]')).map((e) => e.getAttribute('data-value')!)
const down = () => fireEvent.keyDown(input(), { key: 'ArrowDown' })
const up = () => fireEvent.keyDown(input(), { key: 'ArrowUp' })
/** Move the highlight to the row with this cmdk value. */
function highlight(value: string) {
  const to = order().indexOf(value)
  expect(to).toBeGreaterThanOrEqual(0)
  for (let i = 0; i < 20 && selectedValue() !== value; i++) {
    if (order().indexOf(selectedValue()!) < to) down(); else up()
  }
  expect(selectedValue()).toBe(value)
}
/** The cmdk value of the Pages-group row with this label. */
const pageValue = (label: string) => order().find((v) => v.startsWith('page-') && v.endsWith(`-${label}`))!
const cmdD = (init: KeyboardEventInit = {}) => {
  const ev = createEvent.keyDown(input(), { key: 'd', metaKey: true, ...init })
  fireEvent(input(), ev)
  return ev
}
const typeInto = (value: string) => fireEvent.change(input(), { target: { value } })

describe('⌘D / Ctrl+D on a highlighted page row', () => {
  it('⌘D on a highlighted page row toggles that page and prevents the browser bookmark', async () => {
    await openPalette()
    highlight(pageValue('Employees'))
    const ev = cmdD()
    expect(toggle).toHaveBeenCalledTimes(1)
    expect(toggle).toHaveBeenCalledWith(EMPLOYEES)
    expect(ev.defaultPrevented).toBe(true)
    highlight(pageValue('Detachments'))
    cmdD()
    expect(toggle).toHaveBeenLastCalledWith(DETACHMENTS)
  })

  it('Ctrl+D works too; a repeat does not toggle twice', async () => {
    await openPalette()
    highlight(pageValue('Employees'))
    const ev = cmdD({ metaKey: false, ctrlKey: true })
    expect(toggle).toHaveBeenCalledTimes(1)
    expect(toggle).toHaveBeenCalledWith(EMPLOYEES)
    expect(ev.defaultPrevented).toBe(true)
    const held = cmdD({ metaKey: false, ctrlKey: true, repeat: true })
    expect(held.defaultPrevented).toBe(true) // still no bookmark dialog while held
    expect(toggle).toHaveBeenCalledTimes(1)
  })

  it('Alt/Shift variants and a plain D are left alone', async () => {
    await openPalette()
    highlight(pageValue('Employees'))
    expect(cmdD({ shiftKey: true }).defaultPrevented).toBe(false)
    expect(cmdD({ altKey: true }).defaultPrevented).toBe(false)
    expect(cmdD({ metaKey: false }).defaultPrevented).toBe(false)
    expect(toggle).not.toHaveBeenCalled()
  })

  it('⌘D on a person, a pinned site, "+N more" or with no row highlighted does nothing and is not prevented', async () => {
    serverPins = ['d1', 'd2', 'd3', 'd4', 'd5', 'd6']
    m.search.mockImplementation(async (q: string) =>
      q === 'ann' ? [{ id: 'e1', full_name: 'Ann Cruz', guard_code: 'G1', position: 'Guard' }] : [])
    await openPalette()
    // a pinned site, and "+1 more"
    for (const v of ['pinned-d1', 'pinned-view-all']) {
      highlight(v)
      const ev = cmdD()
      expect(ev.defaultPrevented).toBe(false)
    }
    // a person (search results arrive after the 150ms debounce)
    typeInto('ann')
    await waitFor(() => expect(order().some((v) => v.startsWith('employee-e1-'))).toBe(true))
    highlight(order().find((v) => v.startsWith('employee-e1-'))!)
    expect(cmdD().defaultPrevented).toBe(false)
    // nothing to highlight at all
    typeInto('zzzz-no-such-thing')
    await waitFor(() => expect(order()).toHaveLength(0))
    expect(cmdD().defaultPrevented).toBe(false)
    expect(toggle).not.toHaveBeenCalled()
  })
})

describe('row attributes and the touch star', () => {
  it('page rows carry data-page-href and aria-keyshortcuts; recent page rows too; "+N more" does not', async () => {
    serverPins = ['d1', 'd2', 'd3', 'd4', 'd5', 'd6']
    writeRecent('u1', { kind: 'page', id: DETACHMENTS, timestamp: 2 })
    await openPalette()
    const rows = Array.from(document.querySelectorAll<HTMLElement>('[cmdk-item]'))
    const pageRows = rows.filter((r) => r.getAttribute('data-page-href'))
    // two Pages rows + the Recent copy of Detachments
    expect(pageRows.map((r) => r.getAttribute('data-page-href')).sort()).toEqual([DETACHMENTS, DETACHMENTS, EMPLOYEES])
    for (const r of pageRows) {
      expect(r.getAttribute('aria-keyshortcuts')).toBe('Meta+D Control+D')
      expect(document.getElementById(r.getAttribute('aria-describedby')!)!.textContent).toBe(FAV_HINT_TEXT)
    }
    expect(screen.getAllByText(FAV_HINT_TEXT)).toHaveLength(1)
    expect(document.getElementById(FAV_HINT_ID)).not.toBeNull()
    const more = rows.find((r) => r.getAttribute('data-value') === 'pinned-view-all')!
    expect(more.hasAttribute('data-page-href')).toBe(false)
    expect(more.querySelector('[data-fav-icon]')).toBeNull()
    // pinned-site rows keep their own shortcut, not ⌘D
    const pin = rows.find((r) => r.getAttribute('data-value') === 'pinned-d1')!
    expect(pin.getAttribute('aria-keyshortcuts')).toBe('Meta+Backspace Control+Backspace')
    expect(pin.querySelector('[data-fav-icon]')).toBeNull()
  })

  it('touch: the row star is visible on coarse pointers and pins the second, unhighlighted result without navigating', async () => {
    await openPalette()
    const rows = screen.getAllByRole('option')
    expect(rows[0].getAttribute('data-selected')).toBe('true')
    const star = rows[1].querySelector('[data-fav-icon]')!
    expect(star.className).toContain('[@media(pointer:coarse)]:opacity-100')
    expect(star.getAttribute('title')).toBe('Add to favourites')
    expect(star.getAttribute('aria-hidden')).toBe('true')
    fireEvent.pointerDown(star)
    fireEvent.click(star)
    expect(toggle).toHaveBeenCalledTimes(1)
    expect(toggle).toHaveBeenCalledWith(DETACHMENTS)
    expect(m.push).not.toHaveBeenCalled()
    expect(ctx.open).toBe(true)
  })

  it('a pinned page shows a filled amber star titled "Remove from favourites"', async () => {
    m.pinned = new Set([EMPLOYEES])
    await openPalette()
    const stars = document.querySelectorAll<HTMLElement>('[data-fav-icon]')
    expect(stars[0].getAttribute('title')).toBe('Remove from favourites')
    expect(stars[0].className).toContain('text-amber-600')
    expect(stars[1].getAttribute('title')).toBe('Add to favourites')
  })
})

describe('footer button', () => {
  it('offers "Add to favourites" for the highlighted page row; Enter on it toggles, not navigates', async () => {
    await openPalette()
    const btn = screen.getByRole('button', { name: 'Add Employees to favourites' })
    expect(btn.textContent).toBe('Add to favouritesCtrl+D') // label + the shortcut inside the button
    expect(btn.getAttribute('aria-keyshortcuts')).toBe('Meta+D Control+D')
    const kbd = btn.querySelector('kbd') as HTMLElement
    expect(kbd.textContent).toBe('Ctrl+D')
    expect(kbd.getAttribute('aria-hidden')).toBe('true')
    // No separate hint chunk beside it: the shortcut shows once, in the button.
    expect(Array.from(document.querySelectorAll('kbd')).filter((k) => k.textContent === 'Ctrl+D')).toHaveLength(1)
    // On touch-only phones the shortcut chip hides; the button itself stays tappable.
    expect(kbd.className).toContain(TOUCH_HIDDEN)
    expect(btn.className).not.toContain(TOUCH_HIDDEN)
    // Enter/Space stay with the button (cmdk would otherwise open the row).
    expect(fireEvent.keyDown(btn, { key: 'Enter' })).toBe(true)
    fireEvent.click(btn)
    expect(toggle).toHaveBeenCalledTimes(1)
    expect(toggle).toHaveBeenCalledWith(EMPLOYEES)
    expect(m.push).not.toHaveBeenCalled()
    expect(document.activeElement).toBe(input())
  })

  it('reads "Remove from favourites" for a pinned page and is absent for a non-page row', async () => {
    m.pinned = new Set([EMPLOYEES])
    serverPins = ['d1']
    await openPalette()
    highlight(pageValue('Employees'))
    const btn = screen.getByRole('button', { name: 'Remove Employees from favourites' })
    expect(btn.textContent).toBe('Remove from favouritesCtrl+D')
    highlight('pinned-d1')
    expect(screen.queryByRole('button', { name: /favourites$/ })).toBeNull()
    expect(document.body.textContent).not.toContain('Ctrl+D')
  })
})

describe('footer hints on one line', () => {
  it('the ⌘D button drops the generic nav / close chunks and every chunk is whitespace-nowrap', async () => {
    serverPins = ['d1']
    await openPalette()
    highlight(pageValue('Employees'))
    const footerEl = screen.getByRole('button', { name: 'Add Employees to favourites' }).parentElement as HTMLElement
    expect(footerEl.textContent).toContain('Ctrl+D')
    expect(footerEl.textContent).not.toContain('↑↓')
    expect(footerEl.textContent).not.toContain('esc')
    expect(footerEl.textContent).toContain('↵')
    expect(footerEl.textContent).toContain('commands')
    for (const k of footerEl.querySelectorAll('kbd')) expect(k.parentElement?.className).toContain('whitespace-nowrap')
  })
})

describe('footer button accessible name', () => {
  it('names the highlighted page, and follows the highlight to another page', async () => {
    await openPalette()
    expect(screen.getByRole('button', { name: 'Add Employees to favourites' })).toBeTruthy()
    highlight(pageValue('Detachments'))
    expect(screen.getByRole('button', { name: 'Add Detachments to favourites' })).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'Add Employees to favourites' })).toBeNull()
  })
})

describe('this-page commands', () => {
  const commandsShown = async () => {
    await openPalette()
    typeInto('>')
    await waitFor(() => expect(screen.getByText(/No commands match\.|Add this page|Remove this page/)).toBeTruthy())
    return {
      add: screen.queryByText('Add this page to favourites') !== null,
      remove: screen.queryByText('Remove this page from favourites') !== null,
    }
  }

  it('are universal registry entries', () => {
    expect(FAV_COMMANDS.map((c) => [c.id, c.kind])).toEqual([['fav.add-page', 'universal'], ['fav.remove-page', 'universal']])
  })

  it('only "Add" is listed for an unpinned page', async () => {
    expect(await commandsShown()).toEqual({ add: true, remove: false })
  })

  it('only "Remove" is listed for a pinned page', async () => {
    m.pinned = new Set([EMPLOYEES])
    expect(await commandsShown()).toEqual({ add: false, remove: true })
  })

  it('neither is listed when the page is not pinnable', async () => {
    m.thisPage = null
    expect(await commandsShown()).toEqual({ add: false, remove: false })
  })

  it('neither is listed while viewing as someone else', async () => {
    m.fav.persist = false
    expect(await commandsShown()).toEqual({ add: false, remove: false })
  })

  it('picking "Add this page" toggles the current page and closes the palette', async () => {
    await openPalette()
    typeInto('>')
    fireEvent.click(await screen.findByText('Add this page to favourites'))
    expect(toggle).toHaveBeenCalledWith(EMPLOYEES)
    expect(ctx.open).toBe(false)
  })
})

describe('view-as gate', () => {
  it('no star, no ⌘D, no footer button while viewing as someone else', async () => {
    m.fav.persist = false
    await openPalette()
    expect(document.querySelectorAll('[data-fav-icon]')).toHaveLength(0)
    expect(document.querySelectorAll('[data-page-href]')).toHaveLength(0)
    expect(document.querySelectorAll('[aria-keyshortcuts]')).toHaveLength(0)
    expect(document.getElementById(FAV_HINT_ID)).toBeNull()
    highlight(pageValue('Employees'))
    expect(cmdD().defaultPrevented).toBe(false)
    expect(toggle).not.toHaveBeenCalled()
    expect(screen.queryByRole('button', { name: /favourites$/ })).toBeNull()
    expect(document.body.textContent).not.toContain('Ctrl+D')
  })
})

// Recents load when the palette opens (as in the app, where the results only
// render inside the open dialog), so open it first.
function OpenPalette() {
  const { setOpen } = useCmdK()
  useEffect(() => { setOpen(true) }, [setOpen])
  return null
}

describe('a stale Recent "Add this page"', () => {
  it('never removes a pin, and is hidden once the page is pinned', () => {
    // Pinned meanwhile: the Add action must not toggle (that would REMOVE the pin).
    m.pinned = new Set([EMPLOYEES])
    const { result } = renderHook(() => useCommandActions(), {
      wrapper: ({ children }) => <ShortcutsProvider>{children}</ShortcutsProvider>,
    })
    result.current['fav.add-page']()
    expect(toggle).not.toHaveBeenCalled()
    // ...while Remove acts on the pinned page.
    result.current['fav.remove-page']()
    expect(toggle).toHaveBeenCalledTimes(1)
    expect(toggle).toHaveBeenCalledWith(EMPLOYEES)
    // Hidden from the Recent list once the page is pinned.
    writeRecent('u1', { kind: 'command', id: 'fav.add-page', timestamp: 1 })
    const recentUi = (
      <ShortcutsProvider>
        <CmdKProvider userId="u1" entitySearch={false} pages={PAGES} commands={FAV_COMMANDS}>
          <OpenPalette />
          <Command shouldFilter={false}><CmdKResults input="" commandMode={false} /></Command>
        </CmdKProvider>
      </ShortcutsProvider>
    )
    render(recentUi)
    expect(screen.queryByText('Add this page to favourites')).toBeNull()
    cleanup()
    m.pinned = new Set()
    render(recentUi)
    expect(screen.getByText('Add this page to favourites')).toBeTruthy()
  })

  it('Remove is likewise inert for a page that is not pinned', () => {
    const { result } = renderHook(() => useCommandActions(), {
      wrapper: ({ children }) => <ShortcutsProvider>{children}</ShortcutsProvider>,
    })
    result.current['fav.remove-page']()
    expect(toggle).not.toHaveBeenCalled()
    result.current['fav.add-page']()
    expect(toggle).toHaveBeenCalledWith(EMPLOYEES)
  })
})

describe('footer button on an Apple device', () => {
  afterEach(() => { vi.restoreAllMocks() })
  it('shows ⌘D and "Command plus D" (the Mac path of the platform-aware hint)', async () => {
    vi.spyOn(Navigator.prototype, 'platform', 'get').mockReturnValue('MacIntel')
    await openPalette()
    const btn = screen.getByRole('button', { name: 'Add Employees to favourites' })
    expect(btn.textContent).toBe('Add to favourites⌘D')
    const kbd = btn.querySelector('kbd') as HTMLElement
    expect(kbd.textContent).toBe('⌘D')
    expect(kbd.getAttribute('title')).toBe('Command plus D')
  })
  it('shows Ctrl+D and "Control plus D" elsewhere', async () => {
    await openPalette()
    const kbd = screen.getByRole('button', { name: 'Add Employees to favourites' }).querySelector('kbd') as HTMLElement
    expect(kbd.textContent).toBe('Ctrl+D')
    expect(kbd.getAttribute('title')).toBe('Control plus D')
  })
})
