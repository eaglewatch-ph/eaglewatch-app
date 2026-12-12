/** @vitest-environment jsdom */
//
// CompactEmptyState: one short line, an optional helpful link, and no reserved chart height (U5).
import { describe, it, expect } from 'vitest'
import { render, screen } from '@testing-library/react'
import { CompactEmptyState } from '../CompactEmptyState'

describe('CompactEmptyState', () => {
  it('is one line of text and no link by default', () => {
    const { container } = render(<CompactEmptyState text="No warning totals recorded for this range." />)
    expect(container.textContent).toBe('No warning totals recorded for this range.')
    expect(screen.queryByRole('link')).toBeNull()
    // no reserved chart height: nothing sets a fixed or minimum height on the block itself
    const root = container.querySelector('[data-compact-empty]') as HTMLElement
    expect(root.className).not.toMatch(/(^|\s)(h-|min-h-|py-10|py-12|aspect-)/)
  })

  it('renders the action as a link that is a 44px touch target on a phone', () => {
    render(<CompactEmptyState text="Only Feb 2026 has data" action={{ href: '/dashboard/x?from=2026-02-01', label: 'Show Feb 2026 →' }} />)
    const link = screen.getByRole('link', { name: 'Show Feb 2026 →' })
    expect(link.getAttribute('href')).toBe('/dashboard/x?from=2026-02-01')
    expect(link.className).toContain('min-h-[44px]')
  })

  it('is 12px text', () => {
    const { container } = render(<CompactEmptyState text="Nothing here" />)
    expect((container.querySelector('[data-compact-empty]') as HTMLElement).className).toContain('text-xs')
  })
})
