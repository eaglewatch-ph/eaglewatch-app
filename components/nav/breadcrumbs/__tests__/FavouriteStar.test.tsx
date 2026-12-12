import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'

const nav = vi.hoisted(() => ({ search: '' }))
vi.mock('next/navigation', () => ({ usePathname: () => '/p1', useSearchParams: () => new URLSearchParams(nav.search) }))
const fav = vi.hoisted(() => ({
  value: null as null | { persist: boolean; isPinned: (h: string) => boolean; pageFor: (pathname: string, search: string) => { href: string; label: string } | null; toggle: (h: string) => void },
}))
vi.mock('../../FavouritesProvider', () => ({ useOptionalFavourites: () => fav.value }))
import FavouriteStar from '../FavouriteStar'
afterEach(() => { cleanup(); nav.search = '' })

const make = (over: Partial<NonNullable<typeof fav.value>> = {}) => ({
  persist: true, isPinned: () => false, pageFor: vi.fn(() => ({ href: '/p1', label: 'Employees' })), toggle: vi.fn(), ...over,
})

describe('FavouriteStar', () => {
  it('offers to add the current page', () => {
    fav.value = make()
    render(<FavouriteStar />)
    const b = screen.getByRole('button', { name: 'Add Employees to favourites' })
    expect(b.getAttribute('aria-pressed')).toBe('false')
    fireEvent.click(b)
    expect(fav.value!.toggle).toHaveBeenCalledWith('/p1')
  })
  it('asks the provider which page this is with the current pathname and query string', () => {
    nav.search = 'tab=x'
    fav.value = make()
    render(<FavouriteStar />)
    expect(fav.value!.pageFor).toHaveBeenCalledWith('/p1', 'tab=x')
  })
  it('shows the pinned state', () => {
    fav.value = make({ isPinned: () => true })
    render(<FavouriteStar />)
    expect(screen.getByRole('button', { name: 'Remove Employees from favourites' }).getAttribute('aria-pressed')).toBe('true')
  })
  it('pinned star is amber-600 (3:1 non-text contrast); idle stays gray', () => {
    fav.value = make({ isPinned: () => true })
    const { container, unmount } = render(<FavouriteStar />)
    const cls = container.querySelector('svg')!.getAttribute('class')!
    expect(cls).toContain('fill-amber-600')
    expect(cls).toContain('text-amber-600')
    expect(cls).not.toContain('amber-500')
    unmount()
    fav.value = make()
    const idle = render(<FavouriteStar />)
    expect(idle.container.querySelector('svg')!.getAttribute('class')).toContain('text-gray-400')
  })
  it('renders nothing on a page that is not pinnable, while viewing as someone else, or outside the provider', () => {
    for (const v of [make({ pageFor: () => null }), make({ persist: false }), null]) {
      fav.value = v
      const { container, unmount } = render(<FavouriteStar />)
      expect(container.innerHTML).toBe('')
      unmount()
    }
  })
})
