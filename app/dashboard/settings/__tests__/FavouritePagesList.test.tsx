import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'

const THREE = vi.hoisted(() => [{ href: '/a', label: 'Alpha' }, { href: '/b', label: 'Beta' }, { href: '/c', label: 'Gamma' }])
const f = vi.hoisted(() => ({
  favourites: THREE as Array<{ href: string; label: string }>,
  persist: true,
  move: vi.fn(), remove: vi.fn(),
}))
vi.mock('@/components/nav/FavouritesProvider', () => ({
  useFavourites: () => ({ favourites: f.favourites, persist: f.persist }),
  useFavouriteActions: () => ({ move: f.move, remove: f.remove, toggle: vi.fn() }),
}))
import FavouritePagesList from '../FavouritePagesList'
afterEach(() => { cleanup(); f.move.mockClear(); f.remove.mockClear(); f.persist = true; f.favourites = THREE })

const NOTE = 'Not available while viewing as someone else.'

// ONE opening gesture: Radix toggles on pointerdown AND on Enter, so firing
// both opens then closes the menu. Same pattern as MovementRowActions.confirm.test.
async function openMenu(label: string) {
  const trigger = screen.getByRole('button', { name: `${label} actions` })
  await userEvent.setup().click(trigger)
  return trigger
}

describe('FavouritePagesList', () => {
  it('lists favourites in order', () => {
    render(<FavouritePagesList />)
    expect(screen.getByText('Favourite pages')).toBeTruthy()
    expect(screen.getAllByRole('listitem').map((li) => li.textContent)).toEqual([
      expect.stringContaining('Alpha'), expect.stringContaining('Beta'), expect.stringContaining('Gamma'),
    ])
  })
  it('⋯ menu moves and removes (the single-pointer + keyboard route)', async () => {
    render(<FavouritePagesList />)
    await openMenu('Beta')
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Move up' }))
    expect(f.move).toHaveBeenCalledWith('/b', 0)
    await openMenu('Gamma')
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Move to top' }))
    expect(f.move).toHaveBeenCalledWith('/c', 0)
    await openMenu('Alpha')
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Remove' }))
    expect(f.remove).toHaveBeenCalledWith('/a')
  })
  it('first row cannot move up or to the top, last cannot move down, a middle row can do all three', async () => {
    const disabled = async (name: string) => (await screen.findByRole('menuitem', { name })).getAttribute('data-disabled') !== null
    render(<FavouritePagesList />)
    await openMenu('Alpha')
    expect(await disabled('Move up')).toBe(true)
    expect(await disabled('Move to top')).toBe(true)
    expect(await disabled('Move down')).toBe(false)
    fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Escape' })
    cleanup()

    render(<FavouritePagesList />)
    await openMenu('Gamma')
    expect(await disabled('Move down')).toBe(true)
    expect(await disabled('Move up')).toBe(false)
    cleanup()

    render(<FavouritePagesList />)
    await openMenu('Beta')
    expect(await disabled('Move up')).toBe(false)
    expect(await disabled('Move down')).toBe(false)
    expect(await disabled('Move to top')).toBe(false)
  })
  it('native drag reorders on desktop', () => {
    render(<FavouritePagesList />)
    const [a, , c] = screen.getAllByRole('listitem')
    fireEvent.dragStart(c)
    fireEvent.dragOver(a)
    fireEvent.drop(a)
    expect(f.move).toHaveBeenCalledWith('/c', 0)
  })
  it('drag start hands the browser a payload and a move effect (Firefox will not drag without setData)', () => {
    render(<FavouritePagesList />)
    const dataTransfer = { setData: vi.fn(), effectAllowed: 'uninitialized' }
    fireEvent.dragStart(screen.getAllByRole('listitem')[2], { dataTransfer })
    expect(dataTransfer.setData).toHaveBeenCalledWith('text/plain', '/c')
    expect(dataTransfer.effectAllowed).toBe('move')
  })
  it('empty state explains how to pin', () => {
    f.favourites = []
    const { container } = render(<FavouritePagesList />)
    // Raw textContent: the hint is one unbreakable word ('Ctrl+D' has no line-break opportunity).
    expect(container.querySelector('p')!.textContent).toBe("Use ☆ beside a page's title, or press Ctrl+D on a page in Cmd-K, to pin it here.")
    expect(screen.queryByText(NOTE)).toBeNull()
  })
  it('empty while viewing as someone else: only the note, no hint to an action they cannot take', () => {
    f.favourites = []
    f.persist = false
    render(<FavouritePagesList />)
    expect(screen.getByText(NOTE)).toBeTruthy()
    expect(screen.queryByText(/Use ☆/)).toBeNull()
  })
  it('read-only while viewing as someone else (no menus, not draggable)', () => {
    f.persist = false
    render(<FavouritePagesList />)
    expect(screen.queryByRole('button', { name: 'Alpha actions' })).toBeNull()
    expect(screen.getAllByRole('listitem')[0].getAttribute('draggable')).not.toBe('true')
    expect(screen.getByText(NOTE)).toBeTruthy()
  })
})
