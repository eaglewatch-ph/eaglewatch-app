import { describe, it, expect, vi } from 'vitest'
import { render, screen } from '@testing-library/react'

let search = 'date=2026-10-02'
vi.mock('next/navigation', () => ({
  usePathname: () => '/dashboard/reports/securityassistant/planet-sports/soundoff',
  useSearchParams: () => new URLSearchParams(search),
}))

import SoundoffScopeToggle from '../../../_shared/SoundoffScopeToggle'

describe('SoundoffScopeToggle', () => {
  it('renders nothing for a viewer who is not a head SA', () => {
    const { container } = render(<SoundoffScopeToggle isHead={false} mine={false} allLabel="All Planet Sports" />)
    expect(container.firstChild).toBeNull()
  })

  it('shows both links; All is current by default and carries no mine param', () => {
    search = 'date=2026-10-02'
    render(<SoundoffScopeToggle isHead mine={false} allLabel="All Planet Sports" />)
    const all = screen.getByRole('link', { name: 'All Planet Sports' })
    const mineLink = screen.getByRole('link', { name: 'My stores' })
    expect(all.getAttribute('aria-current')).toBe('page')
    expect(mineLink.getAttribute('aria-current')).toBeNull()
    expect(all.getAttribute('href')).toBe('/dashboard/reports/securityassistant/planet-sports/soundoff?date=2026-10-02')
    expect(mineLink.getAttribute('href')).toBe('/dashboard/reports/securityassistant/planet-sports/soundoff?date=2026-10-02&mine=1')
  })

  it('marks My stores as current when mine, and keeps every other param on both links', () => {
    search = 'date=2026-10-02&foo=bar&mine=1'
    render(<SoundoffScopeToggle isHead mine allLabel="All McDonald's" />)
    const all = screen.getByRole('link', { name: "All McDonald's" })
    const mineLink = screen.getByRole('link', { name: 'My stores' })
    expect(mineLink.getAttribute('aria-current')).toBe('page')
    expect(all.getAttribute('aria-current')).toBeNull()
    expect(all.getAttribute('href')).toBe('/dashboard/reports/securityassistant/planet-sports/soundoff?date=2026-10-02&foo=bar')
    expect(mineLink.getAttribute('href')).toContain('mine=1')
    expect(mineLink.getAttribute('href')).toContain('foo=bar')
  })
})
