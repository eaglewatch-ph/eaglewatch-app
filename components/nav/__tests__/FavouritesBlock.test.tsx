import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'

const PI = '/dashboard/admin/reports/post-inspections'
const nav = vi.hoisted(() => ({ pathname: '/dashboard/admin/reports/post-inspections', search: 'tab=guide' }))
vi.mock('next/navigation', () => ({ usePathname: () => nav.pathname, useRouter: () => ({ prefetch: () => {} }), useSearchParams: () => new URLSearchParams(nav.search) }))
const favs = vi.hoisted(() => ({ list: [] as Array<{ href: string; label: string; icon?: string }> }))
vi.mock('../FavouritesProvider', () => ({ useFavourites: () => ({ favourites: favs.list }) }))
const drawer = vi.hoisted(() => ({ setOpen: vi.fn() }))
vi.mock('../MobileNavContext', () => ({ useMobileNav: () => ({ open: true, setOpen: drawer.setOpen, triggerRef: { current: null } }) }))
// useLinkStatus only works under a real next/link, so stand in for the spinner and assert where it sits.
vi.mock('../TabPendingIndicator', () => ({ default: () => <i data-testid="pending" /> }))
import FavouritesBlock from '../FavouritesBlock'
afterEach(() => { cleanup(); favs.list = []; drawer.setOpen.mockClear(); nav.pathname = PI; nav.search = 'tab=guide' })

describe('FavouritesBlock — phone drawer', () => {
  it('a plain click closes the drawer (a query-only change keeps the pathname, so the drawer would otherwise stay open)', () => {
    favs.list = [{ href: `${PI}?tab=detachments`, label: 'Detachment settings' }]
    render(<div onClick={(e) => e.preventDefault()}><FavouritesBlock /></div>) // jsdom cannot navigate
    fireEvent.click(screen.getByRole('link'), { button: 0 })
    expect(drawer.setOpen).toHaveBeenCalledWith(false)
  })
  it('a modified click (new tab) leaves the drawer alone', () => {
    favs.list = [{ href: `${PI}?tab=detachments`, label: 'Detachment settings' }]
    render(<div onClick={(e) => e.preventDefault()}><FavouritesBlock /></div>) // jsdom cannot navigate
    fireEvent.click(screen.getByRole('link'), { button: 0, metaKey: true })
    expect(drawer.setOpen).not.toHaveBeenCalled()
  })
})

describe('FavouritesBlock', () => {
  it('the block carries data-favourites, which SidebarShell uses to find the lit row', () => {
    favs.list = [{ href: `${PI}?tab=guide`, label: 'Guide' }]
    const { container } = render(<FavouritesBlock />)
    const block = container.querySelector('[data-favourites]')
    expect(block?.querySelector('[data-active]')).toBe(screen.getByRole('link'))
  })
  it('each favourite link carries the pending spinner (useLinkStatus needs a Link ancestor), like a sidebar row', () => {
    favs.list = [{ href: `${PI}?tab=guide`, label: 'Guide' }, { href: `${PI}?tab=detachments`, label: 'Detachment settings' }]
    render(<FavouritesBlock />)
    const links = screen.getAllByRole('link')
    expect(links).toHaveLength(2)
    for (const a of links) expect(a.querySelectorAll('[data-testid="pending"]')).toHaveLength(1)
    expect(screen.getAllByTestId('pending')).toHaveLength(2)
  })

  it('renders nothing with no favourites (no new row for people who never pin)', () => {
    const { container } = render(<FavouritesBlock />)
    expect(container.innerHTML).toBe('')
  })
  it('lists favourites in order under a "Favourites" heading', () => {
    favs.list = [{ href: `${PI}?tab=guide`, label: 'Guide' }, { href: `${PI}?tab=detachments`, label: 'Detachment settings' }]
    render(<FavouritesBlock />)
    expect(screen.getByText('Favourites')).toBeTruthy()
    expect(screen.getAllByRole('link').map((a) => a.textContent)).toEqual(['Guide', 'Detachment settings'])
  })
  it('each link carries its label as a title (labels truncate in a narrow sidebar)', () => {
    favs.list = [{ href: `${PI}?tab=guide`, label: 'Guide' }, { href: `${PI}?tab=detachments`, label: 'Detachment settings' }]
    render(<FavouritesBlock />)
    expect(screen.getAllByRole('link').map((a) => a.getAttribute('title'))).toEqual(['Guide', 'Detachment settings'])
  })
  it('highlights only the exact tab, and never sets aria-current (scroll-to-current keeps the group item)', () => {
    favs.list = [{ href: `${PI}?tab=guide`, label: 'Guide' }, { href: `${PI}?tab=detachments`, label: 'Detachment settings' }]
    render(<FavouritesBlock />)
    const [guide, det] = screen.getAllByRole('link')
    expect(guide.getAttribute('data-active')).toBe('')
    expect(det.hasAttribute('data-active')).toBe(false)
    for (const a of screen.getAllByRole('link')) expect(a.hasAttribute('aria-current')).toBe(false)
  })

  it("a plain favourite lights by its sidebar row's rules: Dashboard is exact-match, so it is not lit on another admin page", () => {
    favs.list = [{ href: '/dashboard/admin', label: 'Dashboard' }]
    nav.pathname = '/dashboard/admin/clients'; nav.search = ''
    const { unmount } = render(<FavouritesBlock />)
    expect(screen.getByRole('link').hasAttribute('data-active')).toBe(false)
    unmount()
    nav.pathname = '/dashboard/admin'
    render(<FavouritesBlock />)
    expect(screen.getByRole('link').getAttribute('data-active')).toBe('')
  })
  it("renders the favourite's own icon, not the list fallback", () => {
    favs.list = [{ href: '/dashboard/admin/settings', label: 'App Settings', icon: 'gear' }, { href: '/dashboard/admin/audit-log', label: 'Audit Log' }]
    render(<FavouritesBlock />)
    const [gear, plain] = screen.getAllByRole('link').map((a) => a.querySelector('span')!)
    expect(gear.querySelector('svg')).not.toBeNull()
    expect(plain.querySelector('svg')).not.toBeNull()
    expect(gear.innerHTML).not.toBe(plain.innerHTML)
  })
})
