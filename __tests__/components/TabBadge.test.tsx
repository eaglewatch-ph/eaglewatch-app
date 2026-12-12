// @vitest-environment jsdom
import { describe, it, expect, afterEach } from 'vitest'
import { render, screen, cleanup } from '@testing-library/react'
import {
  TabBadge,
  DOC201_EXPIRED_BADGE_LABEL,
  DOC201_EXPIRING_BADGE_LABEL,
} from '@/components/nav/portal-nav-config'

afterEach(cleanup)

describe('TabBadge', () => {
  it('renders nothing at zero', () => {
    const { container } = render(<TabBadge count={0} />)
    expect(container).toBeEmptyDOMElement()
  })

  it('defaults to the rose tone', () => {
    const { container } = render(<TabBadge count={4} />)
    expect(container.firstElementChild!.className).toContain('bg-rose-500')
  })

  it('renders the amber tone for the expiring count', () => {
    const { container } = render(<TabBadge count={4} tone="amber" />)
    const cls = container.firstElementChild!.className
    expect(cls).toContain('bg-amber-500')
    expect(cls).not.toContain('bg-rose-500')
  })

  it('caps the displayed number but keeps it announced once', () => {
    render(<TabBadge count={601} label={DOC201_EXPIRED_BADGE_LABEL} />)
    expect(screen.getByText('99+', { selector: '[aria-hidden="true"]' })).toBeTruthy()
    expect(screen.getByText(`99+ ${DOC201_EXPIRED_BADGE_LABEL}`)).toBeTruthy()
  })

  it('the two 201 badges are distinguishable to a screen reader', () => {
    render(
      <span>
        <TabBadge count={62} label={DOC201_EXPIRED_BADGE_LABEL} />
        <TabBadge count={12} tone="amber" label={DOC201_EXPIRING_BADGE_LABEL} />
      </span>,
    )
    expect(screen.getByText(`62 ${DOC201_EXPIRED_BADGE_LABEL}`)).toBeTruthy()
    expect(screen.getByText(`12 ${DOC201_EXPIRING_BADGE_LABEL}`)).toBeTruthy()
  })
})
