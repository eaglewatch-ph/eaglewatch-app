// components/nav/__tests__/AccountMenu.test.tsx
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { renderToString } from 'react-dom/server'
import { ShortcutsProvider } from '@/components/shortcuts/ShortcutsContext'

const nav = vi.hoisted(() => ({ pathname: '/dashboard' }))
vi.mock('next/navigation', () => ({ usePathname: () => nav.pathname, useRouter: () => ({ prefetch: () => {} }) }))
const mounts = vi.hoisted(() => ({ n: 0 }))
vi.mock('../SignOutMenuItem', async () => {
  const React = await import('react')
  return {
    default: function FakeSignOutMenuItem() {
      // Counts real mounts (not re-renders): a remount is how a stale
      // "You have N reports" confirmation gets dropped.
      React.useEffect(() => { mounts.n += 1 }, [])
      return <form action="/fake"><button type="submit">Sign out</button></form>
    },
  }
})

// The menu's identity bits follow the session cookie read now (useSessionOwnerState). Signed in as the menu's
// own user unless a test says otherwise.
const session = vi.hoisted(() => ({ current: { kind: 'user', id: 'u1' } as import('@/lib/offline/local-session').LocalSession }))
vi.mock('@/lib/offline/local-session', () => ({ localSessionUser: () => session.current }))

import AccountMenu from '../AccountMenu'
import { resetSignedOutLatchForTests, sendNotice } from '@/lib/offline/notices'

const props = { userId: 'u1', name: 'Maria Santos', email: 'maria@example.com', roles: ['super_admin', 'supervisor'] as ('super_admin' | 'supervisor')[], impersonation: null as { targetName: string; stop: () => Promise<void> } | null }

function ui() {
  return (
    <ShortcutsProvider>
      <AccountMenu {...props} />
      <button type="button">outside</button>
    </ShortcutsProvider>
  )
}
const details = () => document.querySelector('details[data-account-menu]') as HTMLDetailsElement
const summary = () => details().querySelector('summary') as HTMLElement
const items = () => Array.from(details().querySelectorAll<HTMLElement>('[data-account-item]'))

beforeEach(() => { nav.pathname = '/dashboard'; mounts.n = 0; session.current = { kind: 'user', id: 'u1' } })
afterEach(() => { cleanup(); resetSignedOutLatchForTests() }) // the sign-out notice test latches u1 in this tab

// Owner decision 2026-11-11: a cached page's chrome must not show A's name to B (Guard Guide Part A).
describe('AccountMenu identity gate', () => {
  const identityText = ['Maria Santos', 'maria@example.com', 'Super Admin', 'Supervisor']

  it('server HTML carries no name, email or role, only a placeholder; sign-out still works pre-hydration', () => {
    const html = renderToString(<AccountMenu {...props} />)
    for (const t of identityText) expect(html).not.toContain(t)
    expect(html).toContain('data-account-identity="pending"')
    expect(html).toContain('Account')
    expect(html).toContain('<form')
    expect(html).toContain('Sign out')
  })

  it('the cookie names this user: name, primary role, email and roles show', () => {
    render(ui())
    expect(details().getAttribute('data-account-identity')).toBe('shown')
    expect(summary().textContent).toContain('Maria Santos')
  })

  it.each([
    ['another user', { kind: 'user', id: 'someone-else' }],
    ['an unreadable cookie', { kind: 'unknown' }],
    ['no session', { kind: 'signed-out' }],
  ] as const)('the cookie reads %s: no identity anywhere, the menu still opens with Sign out', (_label, s) => {
    session.current = s
    render(ui())
    expect(details().getAttribute('data-account-identity')).toBe('hidden')
    fireEvent.click(summary())
    expect(details().open).toBe(true)
    for (const t of identityText) expect(details().textContent).not.toContain(t)
    expect(summary().textContent).toContain('Account')
    expect(details().querySelector('[data-account-panel]')!.textContent).toContain('Sign out')
    expect(details().querySelector('.animate-pulse')).toBeNull() // no endless placeholder
  })

  it("a sign-out notice for this user hides the identity at once", async () => {
    render(ui())
    expect(summary().textContent).toContain('Maria Santos')
    await act(async () => { sendNotice({ kind: 'signing-out', userId: 'u1', attemptId: 'a1' }) })
    await waitFor(() => expect(details().getAttribute('data-account-identity')).toBe('hidden'))
    expect(summary().textContent).not.toContain('Maria Santos')
  })
})

describe('AccountMenu', () => {
  it('server HTML already contains the closed panel with the sign-out form (works before hydration)', () => {
    const html = renderToString(<AccountMenu {...props} />)
    expect(html).toMatch(/<details[^>]*data-account-menu/)
    expect(html).not.toMatch(/<details[^>]*\sopen/)
    expect(html).toContain('<form')
    expect(html).toContain('Sign out')
    expect(html).toContain('/dashboard/settings?section=display')
  })

  it('summary shows the name, "Account" and only the primary role', () => {
    render(ui())
    expect(details().open).toBe(false)
    expect(summary().hasAttribute('aria-expanded')).toBe(false) // native summary semantics only
    expect(summary().textContent).toContain('Maria Santos')
    expect(summary().textContent).toContain('Account')
    expect(summary().textContent).toContain('Super Admin')
    expect(summary().textContent).not.toContain('Supervisor')
  })

  it('click toggles open; the header lists every role and the email; items in order', () => {
    render(ui())
    fireEvent.click(summary())
    expect(details().open).toBe(true)
    const panel = details().querySelector('[data-account-panel]')!
    expect(panel.textContent).toContain('maria@example.com')
    expect(panel.textContent).toContain('Supervisor')
    expect(items().map((i) => i.textContent?.replace('?', '').trim())).toEqual([
      'Display settings', 'Notification settings', 'Keyboard shortcuts',
    ])
    expect(panel.textContent).toContain('Sign out')
    fireEvent.click(summary())
    expect(details().open).toBe(false)
  })

  it('links deep-link to the settings sections; the shortcuts item is desktop-only', () => {
    render(ui())
    fireEvent.click(summary())
    expect(items()[0].getAttribute('href')).toBe('/dashboard/settings?section=display')
    expect(items()[1].getAttribute('href')).toBe('/dashboard/settings?section=notifications')
    expect(items()[2].className).toContain('hidden')
    expect(items()[2].className).toContain('md:flex')
  })

  it('ArrowDown on the summary opens and focuses the first item; arrows wrap; Home/End jump', () => {
    render(ui())
    fireEvent.keyDown(summary(), { key: 'ArrowDown' })
    expect(details().open).toBe(true)
    const all = () => Array.from(details().querySelectorAll<HTMLElement>('[data-account-panel] a[href], [data-account-panel] button'))
    expect(document.activeElement).toBe(all()[0])
    fireEvent.keyDown(document.activeElement!, { key: 'ArrowUp' })
    expect(document.activeElement).toBe(all()[all().length - 1])
    fireEvent.keyDown(document.activeElement!, { key: 'ArrowDown' })
    expect(document.activeElement).toBe(all()[0])
    fireEvent.keyDown(document.activeElement!, { key: 'End' })
    expect(document.activeElement).toBe(all()[all().length - 1])
    fireEvent.keyDown(document.activeElement!, { key: 'Home' })
    expect(document.activeElement).toBe(all()[0])
  })

  it('Escape closes, restores focus to the summary, and does not reach document listeners', () => {
    const docEsc = vi.fn()
    document.addEventListener('keydown', docEsc)
    render(ui())
    fireEvent.click(summary())
    fireEvent.keyDown(items()[1], { key: 'Escape' })
    expect(details().open).toBe(false)
    expect(document.activeElement).toBe(summary())
    expect(docEsc).not.toHaveBeenCalled()
    document.removeEventListener('keydown', docEsc)
  })

  it('Escape with focus outside the menu (body) still closes it and focuses the summary', () => {
    render(ui())
    fireEvent.click(summary())
    expect(document.activeElement).not.toBe(summary())
    fireEvent.keyDown(document.body, { key: 'Escape' })
    expect(details().open).toBe(false)
    expect(document.activeElement).toBe(summary())
  })

  it('the panel is height-capped and scrollable below md, uncapped from md up', () => {
    render(ui())
    const cls = details().querySelector('[data-account-panel]')!.className
    expect(cls).toContain('max-h-[60dvh]')
    expect(cls).toContain('overflow-y-auto')
    expect(cls).toContain('md:max-h-none')
    expect(cls).toContain('md:overflow-visible')
  })

  it('the sign-out item remounts each time the menu closes (drops a stale confirmation)', () => {
    render(ui())
    expect(mounts.n).toBe(1)
    fireEvent.click(summary()) // open: no remount
    expect(mounts.n).toBe(1)
    fireEvent.click(summary()) // close: remount
    expect(mounts.n).toBe(2)
    fireEvent.click(summary())
    fireEvent.keyDown(items()[0], { key: 'Escape' })
    expect(mounts.n).toBe(3)
  })

  it('outside pointerdown closes; focus moving outside closes', async () => {
    render(ui())
    fireEvent.click(summary())
    fireEvent.pointerDown(screen.getByRole('button', { name: 'outside' }))
    expect(details().open).toBe(false)
    fireEvent.click(summary())
    await act(async () => { screen.getByRole('button', { name: 'outside' }).focus() })
    expect(details().open).toBe(false)
  })

  it('focus moving between its own items keeps it open', async () => {
    render(ui())
    fireEvent.click(summary())
    await act(async () => { items()[0].focus() })
    await act(async () => { items()[1].focus() })
    expect(details().open).toBe(true)
  })

  it('a route change closes it', () => {
    const { rerender } = render(ui())
    fireEvent.click(summary())
    nav.pathname = '/dashboard/settings'
    rerender(ui())
    expect(details().open).toBe(false)
  })

  it('adopts an open state the browser set before hydration', () => {
    const container = document.createElement('div')
    container.innerHTML = renderToString(<AccountMenu {...props} />)
    document.body.appendChild(container)
    ;(container.querySelector('details') as HTMLDetailsElement).open = true
    render(<AccountMenu {...props} />, { container, hydrate: true })
    const d = container.querySelector('details') as HTMLDetailsElement
    // React adopted "open": still open after the mount effects (the pathname
    // effect must not close it on mount)…
    expect(d.open).toBe(true)
    // …and React's state is true, so one click CLOSES it (if state were false,
    // the click would set it to open and it would stay open).
    fireEvent.click(container.querySelector('summary') as HTMLElement)
    expect(d.open).toBe(false)
    container.remove()
  })

  it('Keyboard shortcuts opens the help screen; closing it returns focus to the summary', () => {
    render(ui())
    fireEvent.click(summary())
    fireEvent.click(items()[2])
    expect(details().open).toBe(false)
    expect(screen.getByRole('dialog', { name: 'Keyboard shortcuts' })).toBeTruthy()
    fireEvent.keyDown(document, { key: 'Escape' })
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(document.activeElement).toBe(summary())
  })

  describe('impersonation', () => {
    const stop = vi.fn(async () => {})
    const viewing = () => ({ targetName: 'Juan Cruz', stop })
    const uiViewing = () => (
      <ShortcutsProvider>
        <AccountMenu {...props} impersonation={viewing()} />
        <button type="button">outside</button>
      </ShortcutsProvider>
    )
    beforeEach(() => stop.mockClear())

    it('not impersonating: no "Viewing as" text and no amber dot anywhere', () => {
      const { container } = render(ui())
      expect(container.textContent).not.toContain('Viewing as')
      expect(container.textContent).not.toContain('viewing as')
      expect(summary().querySelector('.bg-amber-500')).toBeNull()
    })

    it('SSR markup has a working Stop form inside the closed <details>, without the target name', () => {
      const html = renderToString(<AccountMenu {...props} impersonation={viewing()} />)
      expect(html).not.toMatch(/<details[^>]*\sopen/)
      // React splits adjacent text with <!-- --> markers; strip them to read the label.
      const panel = html.slice(html.indexOf('data-account-panel')).replace(/<!-- -->/g, '')
      expect(panel).toMatch(/<form[^>]*>\s*<button[^>]*type="submit"[^>]*>/)
      expect(panel).toContain('Viewing as another account — Stop')
      expect(html).not.toContain('Juan Cruz')
    })

    it('the cookie names someone else: Stop still works, the target name stays hidden', async () => {
      session.current = { kind: 'user', id: 'someone-else' }
      render(uiViewing())
      expect(summary().querySelector('.sr-only')).toBeNull()
      expect(summary().querySelector('.bg-amber-500')).toBeNull()
      fireEvent.click(summary())
      const form = screen.getByRole('button', { name: 'Viewing as another account — Stop' }).closest('form')!
      expect(document.body.textContent).not.toContain('Juan Cruz')
      fireEvent.submit(form)
      await waitFor(() => expect(stop).toHaveBeenCalledTimes(1))
    })

    it('is the FIRST focusable in the panel: ArrowDown from the summary focuses it', () => {
      render(uiViewing())
      fireEvent.keyDown(summary(), { key: 'ArrowDown' })
      expect(details().open).toBe(true)
      const stopBtn = screen.getByRole('button', { name: 'Viewing as Juan Cruz — Stop' })
      expect(document.activeElement).toBe(stopBtn)
      expect(items()[0]).toBe(stopBtn)
    })

    it('the summary carries an sr-only "(viewing as Juan Cruz)" and an aria-hidden amber dot', () => {
      render(uiViewing())
      const sr = summary().querySelector('.sr-only')
      expect(sr?.textContent).toBe('(viewing as Juan Cruz)')
      const dot = summary().querySelector('.bg-amber-500')
      expect(dot).not.toBeNull()
      expect(dot!.getAttribute('aria-hidden')).toBe('true')
    })

    it('submitting the form runs the passed stop action', async () => {
      render(uiViewing())
      fireEvent.click(summary())
      const form = screen.getByRole('button', { name: 'Viewing as Juan Cruz — Stop' }).closest('form')!
      fireEvent.submit(form)
      await waitFor(() => expect(stop).toHaveBeenCalledTimes(1))
    })
  })
})
