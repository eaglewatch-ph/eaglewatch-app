// A sidebar row whose badge has only a live source (7th-Day Approvals: no server count on every page load).
import { describe, expect, it, vi } from 'vitest'
import { render, screen } from '@testing-library/react'

vi.mock('next/navigation', () => ({ usePathname: () => '/x' }))
vi.mock('../MenuLink', () => ({ default: ({ children }: { children: React.ReactNode }) => <a href="/y">{children}</a> }))
vi.mock('../TabPendingIndicator', () => ({ default: () => null }))
vi.mock('../LiveCountBadge', () => ({ LiveCountBadge: (p: { source: string; fetchOnMount?: boolean }) => <span>badge {p.source} {String(p.fetchOnMount)}</span> }))

import NavItem from '../NavItem'

describe('NavItem with a live-only badge', () => {
  // NavItem drew a pill only for a server-counted source, so the row would never show how many cases wait.
  it('mounts the live badge and has it read at once', () => {
    render(<NavItem href="/y" label="7th-Day Approvals" icon={null} liveBadgeSource="sevenDayPending" />)
    expect(screen.getByText('badge sevenDayPending true')).toBeInTheDocument()
  })
})
