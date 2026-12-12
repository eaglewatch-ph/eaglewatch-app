import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'

vi.mock('next/navigation', () => ({ usePathname: () => '/dashboard', useRouter: () => ({ prefetch: () => {} }) }))
vi.mock('../SignOutMenuItem', () => ({ default: () => <button type="submit">Sign out</button> }))

import SidebarShell from '../SidebarShell'
import AccountMenu from '../AccountMenu'
import { MobileNavProvider, MobileNavTrigger } from '../MobileNavContext'
import { ShortcutsProvider } from '@/components/shortcuts/ShortcutsContext'

const desc = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'offsetParent')
const realMatchMedia = window.matchMedia
beforeAll(() => {
  Object.defineProperty(HTMLElement.prototype, 'offsetParent', { configurable: true, get() { return this.parentNode } })
})
afterAll(() => { if (desc) Object.defineProperty(HTMLElement.prototype, 'offsetParent', desc) })
afterEach(() => { cleanup(); window.matchMedia = realMatchMedia })

function setup() {
  return render(
    <ShortcutsProvider>
      <MobileNavProvider>
        <MobileNavTrigger />
        <SidebarShell>
          <AccountMenu userId="u1" name="Maria Santos" email="m@example.com" roles={['guard']} impersonation={null} />
          {/* preventDefault ONLY (no stopPropagation), so the drawer's own
              defaultPrevented check is what keeps it open */}
          <button type="button" onKeyDown={(e) => { if (e.key === 'Escape') e.preventDefault() }}>
            prevents escape
          </button>
          <a href="/x">last link</a>
        </SidebarShell>
      </MobileNavProvider>
    </ShortcutsProvider>,
  )
}
const hamburger = () => screen.getByRole('button', { name: 'Open navigation' })
const drawer = () => screen.queryByRole('dialog', { name: 'Navigation' })
const summary = () => document.querySelector('details[data-account-menu] summary') as HTMLElement

describe('SidebarShell drawer', () => {
  it('is a modal dialog only while open, and focus moves into it', () => {
    setup()
    expect(drawer()).toBeNull()
    fireEvent.click(hamburger())
    expect(drawer()!.getAttribute('aria-modal')).toBe('true')
    expect(drawer()!.contains(document.activeElement)).toBe(true)
  })

  it('Tab wraps inside the drawer in both directions', () => {
    setup()
    fireEvent.click(hamburger())
    screen.getByText('last link').focus()
    fireEvent.keyDown(document.activeElement!, { key: 'Tab' })
    expect(drawer()!.contains(document.activeElement)).toBe(true)
    expect(document.activeElement).not.toBe(screen.getByText('last link'))
    const first = document.activeElement
    fireEvent.keyDown(first!, { key: 'Tab', shiftKey: true })
    expect(document.activeElement).toBe(screen.getByText('last link'))
  })

  it('Escape closes it and focus returns to the hamburger even though the tap never focused it', () => {
    setup()
    fireEvent.click(hamburger()) // jsdom, like iOS Safari, does not focus on click
    expect(document.activeElement).not.toBe(hamburger())
    fireEvent.keyDown(document.activeElement!, { key: 'Escape' })
    expect(drawer()).toBeNull()
    expect(document.activeElement).toBe(hamburger())
  })

  it('an Escape something inside already handled (defaultPrevented) does not close it', () => {
    setup()
    fireEvent.click(hamburger())
    const b = screen.getByRole('button', { name: 'prevents escape' })
    b.focus()
    fireEvent.keyDown(b, { key: 'Escape' })
    expect(drawer()).not.toBeNull()
  })

  it('Escape with the account menu open closes only the menu, then the next closes the drawer', () => {
    setup()
    fireEvent.click(hamburger())
    fireEvent.click(summary())
    const details = summary().parentElement as HTMLDetailsElement
    expect(details.open).toBe(true)
    fireEvent.keyDown(summary(), { key: 'Escape' })
    expect(details.open).toBe(false)
    expect(drawer()).not.toBeNull()
    fireEvent.keyDown(summary(), { key: 'Escape' })
    expect(drawer()).toBeNull()
  })

  it('Escape with the menu open but focus outside it closes only the menu; the next Escape closes the drawer', () => {
    setup()
    fireEvent.click(hamburger())
    fireEvent.click(summary()) // like iOS Safari: the tap never focuses the summary
    const details = summary().parentElement as HTMLDetailsElement
    expect(details.open).toBe(true)
    const last = screen.getByText('last link') // NOT focused
    fireEvent.keyDown(last, { key: 'Escape' })
    expect(details.open).toBe(false)
    expect(drawer()).not.toBeNull()
    fireEvent.keyDown(last, { key: 'Escape' })
    expect(drawer()).toBeNull()
  })

  it('choosing a Settings link in the account menu closes the phone drawer (same-page link: no pathname change)', () => {
    setup()
    fireEvent.click(hamburger())
    fireEvent.click(summary())
    const link = screen.getByRole('link', { name: 'Display settings' })
    link.addEventListener('click', (e) => e.preventDefault()) // jsdom: no real navigation
    fireEvent.click(link)
    expect(drawer()).toBeNull()
    // Recorded behaviour: focus returns to the hamburger (not <body>).
    expect(document.activeElement).toBe(hamburger())
  })

  it('shortcut help over the drawer: Escape closes only the help; Tab stays in the help', () => {
    setup()
    fireEvent.click(hamburger())
    fireEvent.keyDown(window, { key: '?', shiftKey: true })
    const help = screen.getByRole('dialog', { name: 'Keyboard shortcuts' })
    const close = screen.getByRole('button', { name: 'Close' })
    close.focus()
    fireEvent.keyDown(close, { key: 'Tab' })
    expect(help.contains(document.activeElement)).toBe(true)
    fireEvent.keyDown(document.activeElement!, { key: 'Escape' })
    expect(screen.queryByRole('dialog', { name: 'Keyboard shortcuts' })).toBeNull()
    expect(drawer()).not.toBeNull()
  })

  it('widening past md closes it', async () => {
    let onChange = null as ((e: { matches: boolean }) => void) | null
    window.matchMedia = vi.fn().mockReturnValue({
      matches: false,
      addEventListener: (_: string, cb: (e: { matches: boolean }) => void) => { onChange = cb },
      removeEventListener: vi.fn(),
    }) as unknown as typeof window.matchMedia
    setup()
    fireEvent.click(hamburger())
    await act(async () => { onChange!({ matches: true }) })
    expect(drawer()).toBeNull()
  })

  it('help over the drawer, then widen, then close help: focus stays in help and scrolling comes back', async () => {
    let onChange = null as ((e: { matches: boolean }) => void) | null
    window.matchMedia = vi.fn().mockReturnValue({
      matches: false,
      addEventListener: (_: string, cb: (e: { matches: boolean }) => void) => { onChange = cb },
      removeEventListener: vi.fn(),
    }) as unknown as typeof window.matchMedia
    document.body.style.overflow = ''
    setup()
    // A real desktop/Android tap focuses the hamburger, so the drawer trap's
    // recorded opener is a live element it could wrongly pull focus back to.
    hamburger().focus()
    fireEvent.click(hamburger())
    fireEvent.keyDown(window, { key: '?', shiftKey: true })
    const help = screen.getByRole('dialog', { name: 'Keyboard shortcuts' })
    expect(help.contains(document.activeElement)).toBe(true)
    await act(async () => { onChange!({ matches: true }) })      // drawer closes underneath
    expect(drawer()).toBeNull()
    expect(help.contains(document.activeElement)).toBe(true)  // not pulled to the hamburger
    expect(document.body.style.overflow).toBe('hidden')       // help still holds the lock
    fireEvent.keyDown(document.activeElement!, { key: 'Escape' })
    expect(screen.queryByRole('dialog', { name: 'Keyboard shortcuts' })).toBeNull()
    expect(document.body.style.overflow).toBe('')             // nothing open → scrollable
  })

  // The dashboard's card "⋯" menus were also "Open menu" (14 on the admin
  // dashboard), so a screen reader's button list couldn't tell the
  // hamburger apart. The drawer's own buttons name what they control.
  it('the hamburger and close buttons are named for the navigation', () => {
    setup()
    expect(hamburger()).toBeTruthy()
    fireEvent.click(hamburger())
    expect(screen.getAllByRole('button', { name: 'Close navigation' })).toHaveLength(2) // backdrop + ✕
    expect(screen.queryByRole('button', { name: /menu$/ })).toBeNull()
  })

  // 100vh (`h-screen`) is taller than a phone's visible screen while the
  // browser toolbar shows, so the drawer's last links sat behind it.
  it('the drawer is sized to the visible screen (dvh), not 100vh', () => {
    setup()
    fireEvent.click(hamburger())
    const cls = drawer()!.className
    expect(cls.split(' ')).toContain('h-dvh')
    expect(cls).not.toMatch(/\bh-screen\b/)
  })
})
