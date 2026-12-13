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

afterEach(() => { vi.useRealTimers(); cleanup(); router.prefetch.mockClear(); router.linkProps.length = 0 })

describe('MenuLink', () => {
  it('turns viewport prefetch off', () => {
    render(<MenuLink href="/dashboard/a">A</MenuLink>)
    expect(router.linkProps.every((p) => p.prefetch === false)).toBe(true)
  })
  it('prefetches after the mouse rests 100 ms, not before', () => {
    // Failure caught: prefetching on the bare pointerenter (no hover intent).
    vi.useFakeTimers()
    render(<MenuLink href="/dashboard/a">A</MenuLink>)
    fireEvent.pointerEnter(screen.getByRole('link'), { pointerType: 'mouse' })
    vi.advanceTimersByTime(99)
    expect(router.prefetch).not.toHaveBeenCalled()
    vi.advanceTimersByTime(1)
    expect(router.prefetch).toHaveBeenCalledTimes(1)
    expect(router.prefetch).toHaveBeenCalledWith('/dashboard/a')
  })
  it('a second enter while the timer is pending does not schedule a second prefetch', () => {
    // Failure caught: a duplicate pointerenter queued two prefetch calls for one hover.
    vi.useFakeTimers()
    render(<MenuLink href="/dashboard/a">A</MenuLink>)
    fireEvent.pointerEnter(screen.getByRole('link'), { pointerType: 'mouse' })
    fireEvent.pointerEnter(screen.getByRole('link'), { pointerType: 'mouse' })
    vi.advanceTimersByTime(500)
    expect(router.prefetch).toHaveBeenCalledTimes(1)
  })
  it('a sweep (enter then leave within 100 ms) never prefetches', () => {
    // Failure caught: crossing the menu prefetched every row the pointer passed over.
    vi.useFakeTimers()
    render(<MenuLink href="/dashboard/a">A</MenuLink>)
    fireEvent.pointerEnter(screen.getByRole('link'), { pointerType: 'mouse' })
    vi.advanceTimersByTime(60)
    fireEvent.pointerLeave(screen.getByRole('link'), { pointerType: 'mouse' })
    vi.advanceTimersByTime(500)
    expect(router.prefetch).not.toHaveBeenCalled()
  })
  it('hovering the same row again later prefetches again', () => {
    // Failure caught (#28): a refresh/save dropped Next's prefetched segments but the row stayed blocked for 5 min.
    vi.useFakeTimers()
    render(<MenuLink href="/dashboard/a">A</MenuLink>)
    const link = screen.getByRole('link')
    fireEvent.pointerEnter(link, { pointerType: 'mouse' })
    vi.advanceTimersByTime(100)
    fireEvent.pointerLeave(link, { pointerType: 'mouse' })
    vi.advanceTimersByTime(20_000)
    fireEvent.pointerEnter(link, { pointerType: 'mouse' })
    vi.advanceTimersByTime(100)
    expect(router.prefetch).toHaveBeenCalledTimes(2)
  })
  it('a press before the delay cancels the prefetch', () => {
    // Failure caught: a click navigates anyway, so a late prefetch would duplicate that request.
    vi.useFakeTimers()
    render(<MenuLink href="/dashboard/a">A</MenuLink>)
    fireEvent.pointerEnter(screen.getByRole('link'), { pointerType: 'mouse' })
    vi.advanceTimersByTime(50)
    fireEvent.pointerDown(screen.getByRole('link'), { pointerType: 'mouse' })
    vi.advanceTimersByTime(500)
    expect(router.prefetch).not.toHaveBeenCalled()
  })
  it('unmounting before the delay cancels the prefetch', () => {
    // Failure caught: the timer outlived the row and prefetched from an unmounted menu.
    vi.useFakeTimers()
    const { unmount } = render(<MenuLink href="/dashboard/a">A</MenuLink>)
    fireEvent.pointerEnter(screen.getByRole('link'), { pointerType: 'mouse' })
    unmount()
    vi.advanceTimersByTime(500)
    expect(router.prefetch).not.toHaveBeenCalled()
  })
  it('forwards the caller\'s own pointer handlers', () => {
    // Failure caught: intercepting leave/down swallowed the caller's handlers.
    vi.useFakeTimers()
    const calls: string[] = []
    render(
      <MenuLink
        href="/dashboard/a"
        onPointerEnter={() => calls.push('enter')}
        onPointerLeave={() => calls.push('leave')}
        onPointerDown={() => calls.push('down')}
      >A</MenuLink>,
    )
    const link = screen.getByRole('link')
    fireEvent.pointerEnter(link, { pointerType: 'mouse' })
    fireEvent.pointerDown(link, { pointerType: 'mouse' })
    fireEvent.pointerLeave(link, { pointerType: 'mouse' })
    expect(calls).toEqual(['enter', 'down', 'leave'])
  })
  it('prefetches the new destination when the same mounted row changes href', () => {
    vi.useFakeTimers()
    const { rerender } = render(<MenuLink href="/dashboard/a">A</MenuLink>)
    const link = screen.getByRole('link')
    fireEvent.pointerEnter(link, { pointerType: 'mouse' })
    vi.advanceTimersByTime(100)
    fireEvent.pointerLeave(link, { pointerType: 'mouse' })
    rerender(<MenuLink href="/dashboard/b">A</MenuLink>)
    fireEvent.pointerEnter(screen.getByRole('link'), { pointerType: 'mouse' })
    vi.advanceTimersByTime(100)
    expect(router.prefetch.mock.calls).toEqual([['/dashboard/a'], ['/dashboard/b']])
  })
  it('prefetches the new href when it changes while the hover timer is pending', () => {
    // Failure caught: using the timer closure's href instead of latestHref would prefetch the old destination after a mid-hover href change.
    vi.useFakeTimers()
    const { rerender } = render(<MenuLink href="/dashboard/a">A</MenuLink>)
    fireEvent.pointerEnter(screen.getByRole('link'), { pointerType: 'mouse' })
    vi.advanceTimersByTime(50)
    rerender(<MenuLink href="/dashboard/b">A</MenuLink>)
    vi.advanceTimersByTime(50)
    expect(router.prefetch.mock.calls).toEqual([['/dashboard/b']])
  })
  it.each(['touch', 'pen'])('does not prefetch on %s pointers', (pointerType) => {
    vi.useFakeTimers()
    render(<MenuLink href="/dashboard/a">A</MenuLink>)
    fireEvent.pointerEnter(screen.getByRole('link'), { pointerType })
    vi.advanceTimersByTime(500)
    expect(router.prefetch).not.toHaveBeenCalled()
  })
})

describe('NavItem', () => {
  it('is a hover-only link and prefetches the hub target, not the highlight href', () => {
    vi.useFakeTimers()
    render(<NavItem href="/dashboard/hub" target="/dashboard/hub/first" label="Hub" icon={null} />)
    expect(router.linkProps.every((p) => p.prefetch === false)).toBe(true)
    fireEvent.pointerEnter(screen.getByRole('link'), { pointerType: 'mouse' })
    vi.advanceTimersByTime(100)
    expect(router.prefetch).toHaveBeenCalledWith('/dashboard/hub/first')
  })
})
