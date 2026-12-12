import { describe, it, expect } from 'vitest'
import { render } from '@testing-library/react'
import { TabBadge } from '../portal-nav-config'

describe('TabBadge', () => {
  // The sr-only label is position:absolute. Without a positioned badge it
  // escaped the desktop tab strip's scroller and widened the whole supervisors
  // portal by 558px whenever there were unread notifications (2026-10-06).
  it('is the containing block for its screen-reader label', () => {
    const { container } = render(<TabBadge count={3} label="unread" />)
    const badge = container.firstElementChild as HTMLElement
    expect(badge.className.split(/\s+/)).toContain('relative')
    expect(badge.querySelector('.sr-only')?.textContent).toBe('3 unread')
  })

  it('renders nothing at zero', () => {
    const { container } = render(<TabBadge count={0} />)
    expect(container.firstElementChild).toBeNull()
  })
})
