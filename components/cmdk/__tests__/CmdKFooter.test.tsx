/**
 * @vitest-environment jsdom
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import type { ReactNode } from 'react'

const m = vi.hoisted(() => ({ get: vi.fn(), unpin: vi.fn() }))
vi.mock('next/navigation', () => ({ usePathname: () => '/dashboard', useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }) }))
vi.mock('@/lib/dashboard/actions/my-sites', () => ({ getPinnedDetachments: m.get, unpinDetachment: m.unpin }))
vi.mock('sonner', () => ({ toast: { error: vi.fn(), warning: vi.fn() } }))

import { Command } from '@/components/ui/command'
import { CmdKFooter } from '../CmdKFooter'
import { CmdKProvider, useCmdK } from '../CmdKProvider'
import { MobileNavProvider } from '@/components/nav/MobileNavContext'
import { ShortcutsProvider } from '@/components/shortcuts/ShortcutsContext'
import type { PalettePage } from '@/lib/cmdk/types'
import { TOUCH_HIDDEN } from '@/lib/ui/platform'

/** The hint prints ⌘ on Apple devices and Ctrl elsewhere (jsdom is neither): pose as a Mac. */
function setPlatform(platform: string) {
  Object.defineProperty(window.navigator, 'platform', { value: platform, configurable: true })
}
afterEach(() => { cleanup(); document.body.innerHTML = ''; delete (window.navigator as { platform?: string }).platform })
beforeEach(() => { m.get.mockReset().mockResolvedValue([]); m.unpin.mockReset(); setPlatform('MacIntel') })

// A page that unlocks the `bio <site>` scope, and one that unlocks `dar <site>`.
const scopePages: PalettePage[] = [
  { label: 'Biometrics Audit', href: '/dashboard/admin/manhour/biometrics', sectionKey: null },
  { label: 'DAR', href: '/dashboard/admin/manhour/dar', sectionKey: null },
]

/** The footer reads the highlighted row from cmdk's store, so it needs a <Command>. */
function footer(entitySearch: boolean, pages: PalettePage[] = scopePages, highlighted = '', entityMode?: 'admin' | 'portal'): ReactNode {
  return (
    <ShortcutsProvider>
      <MobileNavProvider>
        <CmdKProvider pages={pages} commands={[]} userId="u1" entitySearch={entitySearch} entityMode={entityMode}>
          <Command shouldFilter={false} value={highlighted} onValueChange={() => {}}>
            <CmdKFooter />
          </Command>
        </CmdKProvider>
      </MobileNavProvider>
    </ShortcutsProvider>
  )
}

describe('CmdKFooter', () => {
  it('entitySearch (admin): "> commands" plus the per-site scope hint', () => {
    const { container } = render(footer(true))
    expect(container.textContent).toContain('commands')
    expect(container.textContent).not.toContain('actions')
    expect(container.textContent).toContain('bio / dar')
    expect(container.textContent).toContain('+ site')
  })

  it('no entitySearch (non-admin): "> actions" and NO scope hint, even if a scope page is listed', () => {
    const { container } = render(footer(false))
    expect(container.textContent).toContain('actions')
    expect(container.textContent).not.toContain('commands')
    expect(container.textContent).not.toContain('+ site')
    expect(container.textContent).not.toContain('bio')
  })

  it('portal mode (supervisor / SA): "> commands" but NO bio/dar scope hint (those scopes are admin-only)', () => {
    const { container } = render(footer(true, scopePages, '', 'portal'))
    expect(container.textContent).toContain('commands')
    expect(container.textContent).not.toContain('+ site')
    expect(container.textContent).not.toContain('bio')
  })

  describe('one-line hints', () => {
    it('with no contextual hint: the generic nav / open / close / commands chunks all show', () => {
      const { container } = render(footer(true))
      const text = container.textContent ?? ''
      for (const w of ['nav', 'open', 'close', 'commands']) expect(text).toContain(w)
      expect(text).toContain('↑↓')
      expect(text).toContain('esc')
    })

    it('every hint chunk (kbd + its word) is whitespace-nowrap', () => {
      const { container } = render(footer(true))
      const kbds = container.querySelectorAll('kbd')
      expect(kbds.length).toBeGreaterThanOrEqual(5) // ↑↓ ↵ esc > scope
      for (const k of kbds) expect(k.parentElement?.className).toContain('whitespace-nowrap')
    })
  })

  describe('touch-only phones (TOUCH_HIDDEN)', () => {
    const chunkOf = (container: HTMLElement, glyph: string) =>
      Array.from(container.querySelectorAll('kbd')).find((k) => k.textContent === glyph)!.parentElement as HTMLElement

    it('the key chunks (nav, open, close) carry the touch-hidden class; the typed > and scope-word chunks do not', () => {
      const { container } = render(footer(true))
      for (const g of ['↑↓', '↵', 'esc']) expect(chunkOf(container, g).className).toContain(TOUCH_HIDDEN)
      for (const g of ['>', 'bio / dar']) expect(chunkOf(container, g).className).not.toContain(TOUCH_HIDDEN)
    })
  })

  describe('unpin hint + button (a pinned row is highlighted)', () => {
    let ctx: ReturnType<typeof useCmdK>
    function Capture() { ctx = useCmdK(); return null }
    const withPins = (entitySearch: boolean, highlighted: string): ReactNode => (
      <ShortcutsProvider>
        <MobileNavProvider>
          <CmdKProvider pages={[]} commands={[]} userId="u1" entitySearch={entitySearch}>
            <Capture />
            <Command shouldFilter={false} value={highlighted} onValueChange={() => {}}>
              <CmdKFooter />
            </Command>
          </CmdKProvider>
        </MobileNavProvider>
      </ShortcutsProvider>
    )
    const load = async () => {
      m.get.mockResolvedValue([{ id: 'd1', name: 'Harbor Mall', city: null, area: null, client_name: null }])
      await act(async () => { ctx.setOpen(true) })
      await act(async () => { await Promise.resolve(); await Promise.resolve() })
    }

    it('shows the ⌘⌫ hint and an "Unpin <name>" button only for a highlighted pinned row', async () => {
      const { container, rerender } = render(withPins(true, 'pinned-d1'))
      await load()
      expect(container.textContent).toContain('⌘⌫')
      // The ⌘⌫ hint makes room: no generic nav / close chunks, but open and commands stay.
      expect(container.textContent).not.toContain('↑↓')
      expect(container.textContent).not.toContain('esc')
      expect(container.textContent).toContain('↵')
      expect(container.textContent).toContain('commands')
      for (const k of container.querySelectorAll('kbd')) expect(k.parentElement?.className).toContain('whitespace-nowrap')
      expect(screen.getByRole('button', { name: 'Unpin Harbor Mall' })).toBeTruthy()
      for (const other of ['pinned-view-all', 'detachment-d1-Harbor Mall', 'page-/x-X', '', 'pinned-gone']) {
        rerender(withPins(true, other))
        expect(container.textContent).not.toContain('⌘⌫')
        expect(container.textContent).toContain('↑↓') // generic chunks are back
        expect(screen.queryByRole('button')).toBeNull()
      }
    })

    it('the ⌘⌫ chord chunk is touch-hidden; the Unpin button itself is not', async () => {
      const { container } = render(withPins(true, 'pinned-d1'))
      await load()
      const chord = Array.from(container.querySelectorAll('kbd')).find((k) => k.textContent === '⌘⌫')!
      expect(chord.parentElement!.className).toContain(TOUCH_HIDDEN)
      expect(screen.getByRole('button', { name: 'Unpin Harbor Mall' }).className).not.toContain(TOUCH_HIDDEN)
    })

    it('prints Ctrl+⌫ (and a Control title) on a non-Apple device', async () => {
      setPlatform('Win32')
      const { container } = render(withPins(true, 'pinned-d1'))
      await load()
      expect(container.textContent).toContain('Ctrl+⌫')
      expect(container.textContent).not.toContain('⌘')
      expect(container.querySelector('kbd[title="Control plus Backspace"]')).toBeTruthy()
    })

    it('a non-admin never gets the hint or the button', async () => {
      const { container } = render(withPins(false, 'pinned-d1'))
      await load()
      expect(container.textContent).not.toContain('⌘⌫')
      expect(screen.queryByRole('button')).toBeNull()
    })

    it('reads "Unpinning <name>…" and is disabled while the write is pending, and cannot fire twice', async () => {
      let finish!: (v: { ok: true; pinned: string[] }) => void
      m.unpin.mockImplementation(() => new Promise((res) => { finish = res }))
      render(withPins(true, 'pinned-d1'))
      await load()
      await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Unpin Harbor Mall' })) })
      const b = screen.getByRole('button', { name: 'Unpinning Harbor Mall…' }) as HTMLButtonElement
      expect(b.disabled).toBe(true)
      await act(async () => { fireEvent.click(b) })
      expect(m.unpin).toHaveBeenCalledTimes(1)
      await act(async () => { finish({ ok: true, pinned: [] }) })
    })
  })
})
