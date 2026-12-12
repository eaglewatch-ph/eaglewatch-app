/**
 * @vitest-environment jsdom
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'

vi.mock('next/navigation', () => ({ usePathname: () => '/dashboard', useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }) }))
vi.mock('@/lib/dashboard/actions/my-sites', () => ({ getPinnedDetachments: async () => [], unpinDetachment: vi.fn() }))
vi.mock('@/lib/settings/single-key-shortcuts-actions', () => ({ saveSingleKeyShortcuts: async () => ({ ok: true }) }))
// `override` pins the hook for the "device not known yet" case (server + first client render).
const dev = vi.hoisted(() => ({ override: undefined as '⌘' | 'Ctrl' | undefined }))
vi.mock('@/lib/ui/platform', async (orig) => {
  const actual = await orig<typeof import('@/lib/ui/platform')>()
  return { ...actual, usePlatformModKey: () => (dev.override === undefined ? actual.usePlatformModKey() : dev.override) }
})
vi.mock('sonner', () => ({ toast: { error: vi.fn(), warning: vi.fn() } }))

import { CmdKProvider } from '../CmdKProvider'
import { MobileNavProvider } from '@/components/nav/MobileNavContext'
import { ShortcutsProvider } from '@/components/shortcuts/ShortcutsContext'

const ui = (
  <ShortcutsProvider>
    <MobileNavProvider>
      <CmdKProvider pages={[]} commands={[]} userId="u1" entitySearch={false}>{null}</CmdKProvider>
    </MobileNavProvider>
  </ShortcutsProvider>
)
const setPlatform = (v: string) => Object.defineProperty(window.navigator, 'platform', { value: v, configurable: true })
const searchKeys = () => {
  fireEvent.keyDown(window, { key: '?', shiftKey: true })
  const dialog = screen.getByRole('dialog', { name: 'Keyboard shortcuts' })
  const item = [...dialog.querySelectorAll('li')].find((li) => li.textContent!.includes('Search pages and actions'))!
  return [...item.querySelectorAll('kbd')].map((k) => k.textContent)
}

beforeEach(() => { Element.prototype.scrollIntoView = vi.fn(); dev.override = undefined })
afterEach(() => { cleanup(); document.body.innerHTML = ''; delete (window.navigator as { platform?: string }).platform })

describe('the palette\'s entry on the shortcut help screen', () => {
  it('lists only ⌘ K on a Mac', () => {
    setPlatform('MacIntel')
    render(ui)
    expect(searchKeys()).toEqual(['⌘K'])
  })

  it('lists only Ctrl+K elsewhere', () => {
    setPlatform('Win32')
    render(ui)
    expect(searchKeys()).toEqual(['Ctrl+K'])
  })

  it('lists Ctrl+K until the device is known (server + first client render), even on a Mac', () => {
    setPlatform('MacIntel')
    dev.override = 'Ctrl'
    render(ui)
    expect(searchKeys()).toEqual(['Ctrl+K'])
  })
})
