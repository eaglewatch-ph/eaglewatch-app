import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'

// REAL provider: Remove must actually drop the row, so focus has to survive the unmount.
vi.mock('@/lib/settings/pinned-pages-actions', () => ({ savePinnedPages: vi.fn(async () => ({ ok: true as const })) }))
vi.mock('sonner', () => ({ toast: { error: vi.fn() } }))
vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn() }) }))
import FavouritesProvider from '@/components/nav/FavouritesProvider'
import FavouritePagesList from '../FavouritePagesList'

afterEach(cleanup)

const PAGES = ['a', 'b', 'c'].map((k) => ({ href: `/${k}`, label: k.toUpperCase(), sectionKey: null }))

function mount(initial: string[]) {
  return render(
    <FavouritesProvider initial={initial} pages={PAGES} ownerId="u1" persist>
      <FavouritePagesList />
    </FavouritesProvider>,
  )
}
async function remove(label: string) {
  const user = userEvent.setup()
  await user.click(screen.getByRole('button', { name: `${label} actions` }))
  await user.click(await screen.findByRole('menuitem', { name: 'Remove' }))
}
const trigger = (label: string) => screen.getByRole('button', { name: `${label} actions` })

describe('FavouritePagesList focus after Remove', () => {
  it('a middle row: focus moves to the next row\'s ⋯ trigger', async () => {
    mount(['/a', '/b', '/c'])
    await remove('B')
    await waitFor(() => expect(document.activeElement).toBe(trigger('C')))
    expect(screen.queryByRole('button', { name: 'B actions' })).toBeNull()
  })
  it('the first row: focus moves to the next row\'s ⋯ trigger', async () => {
    mount(['/a', '/b', '/c'])
    await remove('A')
    await waitFor(() => expect(document.activeElement).toBe(trigger('B')))
  })
  it('the last row: focus moves to the previous row\'s ⋯ trigger', async () => {
    mount(['/a', '/b', '/c'])
    await remove('C')
    await waitFor(() => expect(document.activeElement).toBe(trigger('B')))
  })
  it('the only row: focus moves to the section heading container', async () => {
    mount(['/a'])
    await remove('A')
    const heading = await screen.findByRole('heading', { name: 'Favourite pages' })
    await waitFor(() => expect(document.activeElement).toBe(heading))
  })
  it('a move (not a remove) still lets Radix return focus to the same trigger', async () => {
    mount(['/a', '/b', '/c'])
    const user = userEvent.setup()
    await user.click(trigger('B'))
    await user.click(await screen.findByRole('menuitem', { name: 'Move up' }))
    await waitFor(() => expect(document.activeElement).toBe(trigger('B')))
  })
})
