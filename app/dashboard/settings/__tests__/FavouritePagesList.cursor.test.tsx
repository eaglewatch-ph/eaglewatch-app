import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, render, screen } from '@testing-library/react'

const f = vi.hoisted(() => ({ favourites: [{ href: '/a', label: 'Alpha' }, { href: '/b', label: 'Beta' }], persist: true }))
vi.mock('@/components/nav/FavouritesProvider', () => ({
  useFavourites: () => ({ favourites: f.favourites, persist: f.persist }),
  useFavouriteActions: () => ({ move: vi.fn(), remove: vi.fn(), toggle: vi.fn() }),
}))
import FavouritePagesList from '../FavouritePagesList'
afterEach(() => { cleanup(); f.persist = true; f.favourites = [{ href: '/a', label: 'Alpha' }, { href: '/b', label: 'Beta' }] })

describe('FavouritePagesList drag cursor', () => {
  it('the whole draggable row shows the grab cursor from md up; the ⋯ button keeps the normal one', () => {
    render(<FavouritePagesList />)
    for (const li of screen.getAllByRole('listitem')) {
      expect(li.getAttribute('draggable')).toBe('true')
      expect(li.className).toContain('md:cursor-grab')
      expect(li.className).toContain('md:active:cursor-grabbing')
    }
    expect(screen.getByRole('button', { name: 'Alpha actions' }).className).toContain('md:cursor-default')
  })
  it('no grab cursor when the rows cannot be dragged (viewing as someone else)', () => {
    f.persist = false
    render(<FavouritePagesList />)
    for (const li of screen.getAllByRole('listitem')) {
      expect(li.getAttribute('draggable')).toBe('false')
      expect(li.className).not.toContain('cursor-grab')
    }
  })
})

describe('FavouritePagesList empty-state hint is platform-aware', () => {
  afterEach(() => { vi.restoreAllMocks() })
  const hint = () => render(<FavouritePagesList />).container.querySelector('p')!.textContent
  it('Apple device → ⌘D', () => {
    vi.spyOn(Navigator.prototype, 'platform', 'get').mockReturnValue('iPhone')
    f.favourites = []
    expect(hint()).toBe("Use ☆ beside a page's title, or press ⌘D on a page in Cmd-K, to pin it here.")
  })
  it('elsewhere → Ctrl+D', () => {
    vi.spyOn(Navigator.prototype, 'platform', 'get').mockReturnValue('Win32')
    f.favourites = []
    expect(hint()).toBe("Use ☆ beside a page's title, or press Ctrl+D on a page in Cmd-K, to pin it here.")
  })
})
