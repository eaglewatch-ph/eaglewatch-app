/**
 * @vitest-environment jsdom
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'

vi.mock('next/navigation', () => ({ usePathname: () => '/dashboard', useRouter: () => ({ push: vi.fn() }) }))
vi.mock('@/lib/offline/use-queue-pending', () => ({ useQueuePending: () => ({ pending: 0 }) }))
vi.mock('@/components/offline/QueuePendingBadge', () => ({ default: () => null }))

import ShellTopBar from '../ShellTopBar'
import { CmdKProvider, useCmdK } from '@/components/cmdk/CmdKProvider'
import { MobileNavProvider } from '@/components/nav/MobileNavContext'
import { ShortcutsProvider } from '@/components/shortcuts/ShortcutsContext'

afterEach(() => { cleanup(); document.body.innerHTML = '' })

function OpenProbe() {
  return <output data-testid="open">{String(useCmdK().open)}</output>
}

function renderBar(withProvider = true) {
  const bar = <ShellTopBar hasBell={false} bell={null} />
  return render(
    <ShortcutsProvider>
      <MobileNavProvider>
        {withProvider ? (
          <CmdKProvider pages={[]} commands={[]} userId="u1" entitySearch={false}>
            {bar}
            <OpenProbe />
          </CmdKProvider>
        ) : bar}
      </MobileNavProvider>
    </ShortcutsProvider>,
  )
}

describe('ShellTopBar Search button (every role, every breakpoint)', () => {
  it('with a provider: a "Search" button that opens the palette', () => {
    renderBar()
    const btn = screen.getByRole('button', { name: 'Search' })
    expect(screen.getByTestId('open').textContent).toBe('false')
    fireEvent.click(btn)
    expect(screen.getByTestId('open').textContent).toBe('true')
  })

  it('is not hidden at any breakpoint (no md:hidden / hidden on the button)', () => {
    renderBar()
    const cls = screen.getByRole('button', { name: 'Search' }).className.split(/\s+/)
    expect(cls).not.toContain('md:hidden')
    expect(cls).not.toContain('hidden')
    expect(cls).not.toContain('sm:hidden')
  })

  it('keeps the bar visible from md up even with no bell and an empty queue', () => {
    renderBar()
    const header = screen.getByRole('banner')
    expect(header.className.split(/\s+/)).not.toContain('md:hidden')
  })

  it('no provider: renders without crashing, without the button, and the bar hides from md up', () => {
    renderBar(false)
    expect(screen.queryByRole('button', { name: 'Search' })).toBeNull()
    expect(screen.getByRole('banner').className.split(/\s+/)).toContain('md:hidden')
  })
})
