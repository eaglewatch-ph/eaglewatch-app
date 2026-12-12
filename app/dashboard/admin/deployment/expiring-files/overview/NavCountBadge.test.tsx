import { afterEach, describe, expect, it } from 'vitest'
import { cleanup, render, screen, within } from '@testing-library/react'
import NavCountBadge from './NavCountBadge'
import OverviewJumpNav from './OverviewJumpNav'
import { detachmentsTile, expiredTile, navCount } from './headline-tiles'

afterEach(cleanup)

describe('NavCountBadge', () => {
  it('shows the figure', () => {
    render(<NavCountBadge count="4,212" />)
    expect(screen.getByTestId('nav-count').textContent).toBe('4,212')
  })

  it('a failed read (null) renders nothing at all — never a 0', () => {
    const { container } = render(<NavCountBadge count={null} />)
    expect(container.innerHTML).toBe('')
  })

  it('takes its value from the tile model: a number when the read worked, nothing when it failed', () => {
    const ok = expiredTile({ months: ['2026-10', '2026-11'], rows: [], totals: [1, 9], frozenMonths: {}, detailMonths: {} }, null)
    expect(navCount(ok)).toBe('9')
    expect(navCount(detachmentsTile({ ok: false }))).toBeNull()
  })
})

describe('OverviewJumpNav badge', () => {
  it('renders a chip\'s badge after its label and leaves chips without one bare, in array order', () => {
    render(
      <OverviewJumpNav
        items={[
          { id: 'history', label: 'Monthly history', badge: <NavCountBadge count="12" /> },
          { id: 'by-detachment', label: 'By detachment', badge: <NavCountBadge count={null} /> },
          { id: 'hard-copies', label: 'Hard copies' },
        ]}
      />,
    )
    const links = within(screen.getByRole('navigation', { name: 'Overview sections' })).getAllByRole('link')
    expect(links.map((l) => l.getAttribute('href'))).toEqual(['#history', '#by-detachment', '#hard-copies'])
    expect(links[0].textContent).toBe('Monthly history12')
    expect(within(links[0]).getByTestId('nav-count').textContent).toBe('12')
    expect(links[1].textContent).toBe('By detachment')
    expect(links[2].textContent).toBe('Hard copies')
  })
})
