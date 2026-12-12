// @vitest-environment jsdom
// EWIAPP-2B: the server trail and the client's first trail can differ (e.g. a
// different pathname between server and client), which React reports as a
// hydration mismatch. Registrations cannot cause it (they hydrate against the
// store's empty server snapshot). The trail therefore renders only after mount;
// the server sends a same-height, empty placeholder.
import { afterEach, describe, expect, it, vi } from 'vitest'
import { renderToString } from 'react-dom/server'
import { hydrateRoot, type Root } from 'react-dom/client'
import { act, cleanup, render, screen } from '@testing-library/react'
import type { ReactNode } from 'react'
import { ShortcutsProvider } from '@/components/shortcuts/ShortcutsContext'
import { BreadcrumbName, BreadcrumbProvider, HideBreadcrumbs, SetBreadcrumbs } from '../BreadcrumbContext'
import ShellBreadcrumbs from '../ShellBreadcrumbs'

let mockPath = '/dashboard/admin/deployment/guard-movement'
vi.mock('next/navigation', () => ({
  usePathname: () => mockPath,
  useRouter: () => ({ push: vi.fn() }),
  useSearchParams: () => new URLSearchParams(''),
}))

const reactActGlobal = globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
reactActGlobal.IS_REACT_ACT_ENVIRONMENT = true

// Roots made by hydrate(): Testing Library's cleanup() never unmounts these, and
// each keeps live window/document keydown listeners (ShortcutsProvider).
const hydratedRoots: Root[] = []

afterEach(async () => {
  for (const root of hydratedRoots.splice(0)) await act(async () => { root.unmount() })
  cleanup()
  document.body.innerHTML = ''
  window.sessionStorage.clear()
  mockPath = '/dashboard/admin/deployment/guard-movement'
  vi.restoreAllMocks()
})

function Shell({ children }: { children?: ReactNode }) {
  return (
    <ShortcutsProvider>
      <BreadcrumbProvider>
        {children}
        <ShellBreadcrumbs homePath="/dashboard/admin" />
      </BreadcrumbProvider>
    </ShortcutsProvider>
  )
}

/** Hydrate `html` with `tree`, return everything React reported. */
async function hydrate(html: string, tree: ReactNode) {
  const container = document.createElement('div')
  container.innerHTML = html
  document.body.appendChild(container)
  const recoverable = vi.fn()
  const errors = vi.spyOn(console, 'error').mockImplementation(() => {})
  await act(async () => {
    hydratedRoots.push(hydrateRoot(container, tree, { onRecoverableError: recoverable }))
  })
  return { container, recoverable, errors }
}

describe('ShellBreadcrumbs hydration (EWIAPP-2B)', () => {
  it('server HTML is an empty aria-hidden placeholder: no links, no aria-current', () => {
    const html = renderToString(<Shell />)
    expect(html).toContain('data-trail="placeholder"')
    expect(html).toContain('aria-hidden="true"')
    expect(html).not.toContain('<a ')
    expect(html).not.toContain('aria-current')
    expect(html).not.toContain('<nav')
    expect(html).not.toContain('Guard Movement')
    expect(html).toContain('min-h-[44px] md:min-h-5')
  })

  // DOM-outcome test only: the registration lands in a layout effect after the
  // hydration commit, so it cannot itself cause a mismatch (the mount gate is
  // covered by the pathname test below).
  it('hydrates cleanly and then shows the SetBreadcrumbs trail after mount', async () => {
    const server = renderToString(<Shell />)
    const items = [{ label: 'Sound-off History', href: '/dashboard/x' }, { label: 'Detail' }]
    const { container, recoverable, errors } = await hydrate(server, <Shell><SetBreadcrumbs items={items} /></Shell>)
    expect(recoverable).not.toHaveBeenCalled()
    expect(errors).not.toHaveBeenCalled()
    const nav = container.querySelector('nav[aria-label="Breadcrumb"]')!
    expect(nav).not.toBeNull()
    expect(nav.querySelector('a[href="/dashboard/x"]')?.textContent).toBe('Sound-off History')
    expect(nav.querySelector('[aria-current="page"]')?.textContent).toBe('Detail')
    expect(nav.getAttribute('data-trail')).toBe('3:items')
    expect(container.querySelector('[data-trail="placeholder"]')).toBeNull()
  })

  it('a client pathname different from the server one hydrates without any mismatch', async () => {
    const server = renderToString(<Shell />)
    mockPath = '/dashboard/admin/deployment'
    const { container, recoverable, errors } = await hydrate(server, <Shell />)
    expect(recoverable).not.toHaveBeenCalled()
    expect(errors).not.toHaveBeenCalled()
    const nav = container.querySelector('nav[aria-label="Breadcrumb"]')!
    expect(nav.querySelector('[aria-current="page"]')?.textContent).toBe('Deployment')
  })

  it('a plain client render shows the trail at once, with a label-free data-trail', () => {
    render(<Shell />)
    const nav = screen.getByRole('navigation', { name: 'Breadcrumb' })
    expect(nav.getAttribute('data-trail')).toBe('3:url')
    expect(nav.getAttribute('data-trail')).not.toMatch(/[A-Za-z]{4}/)
    expect(document.querySelector('[data-trail="placeholder"]')).toBeNull()
  })

  it('names a BreadcrumbName refinement in data-trail without carrying the name', () => {
    mockPath = '/dashboard/admin/employees/abc123'
    render(<Shell><BreadcrumbName value="abc123" label="Juan Dela Cruz" /></Shell>)
    const nav = screen.getByRole('navigation', { name: 'Breadcrumb' })
    expect(nav.textContent).toContain('Juan Dela Cruz')
    expect(nav.getAttribute('data-trail')).toMatch(/^\d+:names$/)
  })

  // The hide flag is registered in a layout effect, which never runs on the server,
  // so the server always sends the placeholder; the trail (and placeholder) go away
  // once the page's HideBreadcrumbs registers after mount.
  it('HideBreadcrumbs: hydrates without a mismatch, then leaves neither trail nor placeholder', async () => {
    const html = renderToString(<Shell><HideBreadcrumbs /></Shell>)
    expect(html).not.toContain('<nav')
    const { container, recoverable, errors } = await hydrate(html, <Shell><HideBreadcrumbs /></Shell>)
    expect(recoverable).not.toHaveBeenCalled()
    expect(errors).not.toHaveBeenCalled()
    expect(container.querySelector('nav')).toBeNull()
    expect(container.querySelector('[data-trail]')).toBeNull()
  })
})
