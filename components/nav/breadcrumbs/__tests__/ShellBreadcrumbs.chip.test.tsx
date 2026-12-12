import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, render, screen } from '@testing-library/react'
import { ShortcutsProvider, useShortcutSection } from '@/components/shortcuts/ShortcutsContext'
import { BreadcrumbProvider } from '../BreadcrumbContext'
import ShellBreadcrumbs from '../ShellBreadcrumbs'

vi.mock('next/navigation', () => ({
  usePathname: () => '/dashboard/admin/deployment/guard-movement',
  useRouter: () => ({ push: vi.fn() }),
  useSearchParams: () => new URLSearchParams(''),
}))

afterEach(() => { cleanup(); window.sessionStorage.clear() })

function PageKeys() {
  useShortcutSection({ title: 'This list', items: [{ keys: ['j'], label: 'Next row' }] })
  return null
}

describe('ShellBreadcrumbs ? chip', () => {
  it('sits in the breadcrumb row only when the page has its own shortcuts', () => {
    const { rerender } = render(
      <ShortcutsProvider><BreadcrumbProvider><ShellBreadcrumbs homePath="/dashboard/admin" /></BreadcrumbProvider></ShortcutsProvider>,
    )
    const nav = screen.getByRole('navigation', { name: 'Breadcrumb' })
    expect(nav.querySelector('[aria-label="Keyboard shortcuts for this page"]')).toBeNull()
    rerender(
      <ShortcutsProvider><BreadcrumbProvider><PageKeys /><ShellBreadcrumbs homePath="/dashboard/admin" /></BreadcrumbProvider></ShortcutsProvider>,
    )
    expect(screen.getByRole('navigation', { name: 'Breadcrumb' }).querySelector('[aria-label="Keyboard shortcuts for this page"]')).not.toBeNull()
  })
})
