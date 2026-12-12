/**
 * @vitest-environment jsdom
 */
// The "More" sheet's Search row: it is an action, not a tab. It must close the
// sheet FIRST and open the palette only after the sheet's focus trap released.
import { useEffect } from 'react'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'

vi.mock('next/navigation', () => ({
  usePathname: () => '/dashboard/supervisors-portal/guards',
  useSearchParams: () => new URLSearchParams(),
  useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }),
}))
vi.mock('@/lib/monitoring/sentry-lazy', () => ({ captureExceptionLazy: vi.fn(async () => {}) }))
vi.mock('@/components/nav/PortalBadgeProvider', () => ({
  usePortalBadges: () => ({ unreadNotifications: 0, pendingRequests: 0, expiringDocs: 0, expiredDocs: 0 }),
}))

import SupervisorsPortalBottomBar from '@/components/nav/SupervisorsPortalBottomBar'
import { MORE_TABS } from '@/components/nav/portal-nav-config'
import { CmdKProvider, useCmdK } from '@/components/cmdk/CmdKProvider'
import { MobileNavProvider } from '@/components/nav/MobileNavContext'
import { ShortcutsProvider } from '@/components/shortcuts/ShortcutsContext'

// jsdom has no layout; stub what focus-fallback / use-focus-trap read.
const offsetDesc = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'offsetParent')
beforeAll(() => {
  Object.defineProperty(HTMLElement.prototype, 'offsetParent', { configurable: true, get() { return this.parentNode } })
})
afterAll(() => { if (offsetDesc) Object.defineProperty(HTMLElement.prototype, 'offsetParent', offsetDesc) })
beforeEach(() => {
  vi.spyOn(Element.prototype, 'getClientRects').mockImplementation(() => [{}] as unknown as DOMRectList)
})
afterEach(async () => {
  cleanup()
  // Radix fires its close auto-focus from a 0ms timer AFTER unmount.
  await new Promise((r) => setTimeout(r, 5))
  vi.restoreAllMocks()
  document.body.innerHTML = ''
})

// What the DOM looked like at the moment the palette flipped to open: was the
// More sheet still mounted (two focus traps alive at once)?
const sheetMountedWhenPaletteOpened: boolean[] = []
function Probe() {
  const { open } = useCmdK()
  useEffect(() => {
    if (open) sheetMountedWhenPaletteOpened.push(screen.queryByRole('heading', { name: 'More', hidden: true }) !== null)
  }, [open])
  return <output data-testid="open">{String(open)}</output>
}

function renderBar(withProvider = true) {
  sheetMountedWhenPaletteOpened.length = 0
  const bar = <SupervisorsPortalBottomBar />
  return render(
    <ShortcutsProvider>
      <MobileNavProvider>
        {withProvider ? (
          <CmdKProvider pages={[]} commands={[]} userId="u1" entitySearch={false}>
            {bar}
            <Probe />
          </CmdKProvider>
        ) : bar}
      </MobileNavProvider>
    </ShortcutsProvider>,
  )
}

async function openSheet() {
  const more = screen.getByRole('button', { name: /^More/ })
  more.focus()
  fireEvent.click(more)
  await screen.findByRole('heading', { name: 'More' })
  return more
}

describe('supervisors-portal More sheet: Search row', () => {
  it('is an action (a button), not one of MORE_TABS', () => {
    expect(MORE_TABS.some((t) => t.label === 'Search')).toBe(false)
  })

  it('closes the sheet first, THEN opens the palette (and the row is not a link)', async () => {
    renderBar()
    await openSheet()
    const row = screen.getByRole('button', { name: 'Search' })
    expect(row.closest('a')).toBeNull()
    expect(screen.getByTestId('open').textContent).toBe('false')

    fireEvent.click(row)

    await waitFor(() => expect(screen.getByTestId('open').textContent).toBe('true'))
    expect(screen.queryByRole('heading', { name: 'More' })).toBeNull()
    // The palette opened only after the sheet had unmounted — never both at once.
    expect(sheetMountedWhenPaletteOpened).toEqual([false])
  })

  it('does not open the palette just because the sheet closes another way', async () => {
    renderBar()
    const heading = await openSheet().then(() => screen.getByRole('heading', { name: 'More' }))
    fireEvent.keyDown(heading, { key: 'Escape' })
    await waitFor(() => expect(screen.queryByRole('heading', { name: 'More' })).toBeNull())
    await new Promise((r) => setTimeout(r, 30))
    expect(screen.getByTestId('open').textContent).toBe('false')
  })

  it('without a palette provider there is no Search row', async () => {
    renderBar(false)
    await openSheet()
    expect(screen.queryByRole('button', { name: 'Search' })).toBeNull()
  })
})
