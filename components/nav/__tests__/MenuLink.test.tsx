// Side-menu links must not use Next's default viewport prefetch (the closed phone
// drawer sits just off-screen, so every page view prefetched every menu page: a
// Vercel cost regression) and must prefetch on a MOUSE hover only (a touch tap
// navigates at once, so prefetching on it duplicates the request).
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'

const router = vi.hoisted(() => ({ prefetch: vi.fn(), linkProps: [] as Array<Record<string, unknown>> }))
vi.mock('next/navigation', () => ({
  useRouter: () => ({ prefetch: router.prefetch }),
  usePathname: () => '/dashboard',
}))
vi.mock('next/link', () => ({
  default: (props: Record<string, unknown>) => {
    router.linkProps.push(props)
    const { href, children, prefetch: _p, ...rest } = props as { href: string; children: React.ReactNode; prefetch?: unknown }
    return <a href={href} {...rest}>{children}</a>
  },
}))
vi.mock('../TabPendingIndicator', () => ({ default: () => null }))
import MenuLink from '../MenuLink'
import NavItem from '../NavItem'

afterEach(() => { cleanup(); router.prefetch.mockClear(); router.linkProps.length = 0 })

describe('MenuLink', () => {
  it('turns viewport prefetch off', () => {
    render(<MenuLink href="/dashboard/a">A</MenuLink>)
    expect(router.linkProps.every((p) => p.prefetch === false)).toBe(true)
  })
  it('prefetches once when a mouse enters', () => {
    render(<MenuLink href="/dashboard/a">A</MenuLink>)
    fireEvent.pointerEnter(screen.getByRole('link'), { pointerType: 'mouse' })
    fireEvent.pointerEnter(screen.getByRole('link'), { pointerType: 'mouse' })
    expect(router.prefetch).toHaveBeenCalledTimes(1)
    expect(router.prefetch).toHaveBeenCalledWith('/dashboard/a')
  })
  it('prefetches the same row again once Next\'s prefetch cache entry has gone stale (5 min)', () => {
    // Failure caught: a long-lived dashboard layout never re-prefetched a row after the cache entry expired.
    const now = vi.spyOn(performance, 'now')
    try {
      now.mockReturnValue(1000)
      render(<MenuLink href="/dashboard/a">A</MenuLink>)
      fireEvent.pointerEnter(screen.getByRole('link'), { pointerType: 'mouse' })
      now.mockReturnValue(1000 + 60_000)
      fireEvent.pointerEnter(screen.getByRole('link'), { pointerType: 'mouse' })
      expect(router.prefetch).toHaveBeenCalledTimes(1)
      now.mockReturnValue(1000 + 5 * 60 * 1000 + 1)
      fireEvent.pointerEnter(screen.getByRole('link'), { pointerType: 'mouse' })
      expect(router.prefetch).toHaveBeenCalledTimes(2)
    } finally {
      now.mockRestore()
    }
  })
  it('prefetches the new destination when the same mounted row changes href', () => {
    const { rerender } = render(<MenuLink href="/dashboard/a">A</MenuLink>)
    fireEvent.pointerEnter(screen.getByRole('link'), { pointerType: 'mouse' })
    rerender(<MenuLink href="/dashboard/b">A</MenuLink>)
    fireEvent.pointerEnter(screen.getByRole('link'), { pointerType: 'mouse' })
    fireEvent.pointerEnter(screen.getByRole('link'), { pointerType: 'mouse' })
    expect(router.prefetch.mock.calls).toEqual([['/dashboard/a'], ['/dashboard/b']])
  })
  it.each(['touch', 'pen'])('does not prefetch on %s pointers', (pointerType) => {
    render(<MenuLink href="/dashboard/a">A</MenuLink>)
    fireEvent.pointerEnter(screen.getByRole('link'), { pointerType })
    expect(router.prefetch).not.toHaveBeenCalled()
  })
})

describe('NavItem', () => {
  it('is a hover-only link and prefetches the hub target, not the highlight href', () => {
    render(<NavItem href="/dashboard/hub" target="/dashboard/hub/first" label="Hub" icon={null} />)
    expect(router.linkProps.every((p) => p.prefetch === false)).toBe(true)
    fireEvent.pointerEnter(screen.getByRole('link'), { pointerType: 'mouse' })
    expect(router.prefetch).toHaveBeenCalledWith('/dashboard/hub/first')
  })
})
