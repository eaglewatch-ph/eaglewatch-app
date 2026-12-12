import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'

const save = vi.hoisted(() => vi.fn(async (_o: string, _h: string[]) => ({ ok: true as const }) as { ok?: true; error?: string }))
vi.mock('@/lib/settings/pinned-pages-actions', () => ({ savePinnedPages: (o: string, h: string[]) => save(o, h) }))
const toast = vi.hoisted(() => ({ error: vi.fn() }))
vi.mock('sonner', () => ({ toast }))
vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn() }) }))
import FavouritesProvider, { useFavourites, useFavouriteActions, useOptionalFavourites } from '../FavouritesProvider'

const P = (n: number) => ({ href: `/p${n}`, label: `Page ${n}`, sectionKey: null })
const PAGES = Array.from({ length: 15 }, (_, i) => P(i + 1))

function Probe() {
  const s = useFavourites()
  const a = useFavouriteActions()
  return (
    <div>
      <output data-testid="favs">{s.favourites.map((f) => f.href).join(',')}</output>
      <button onClick={() => a.toggle('/p1')}>t1</button>
      <button onClick={() => a.toggle('/p2')}>t2</button>
      <button onClick={() => a.toggle('/p13')}>t13</button>
      <button onClick={() => a.move('/p2', 0)}>m2</button>
      <button onClick={() => a.remove('/p1')}>r1</button>
    </div>
  )
}
const favs = () => screen.getByTestId('favs').textContent
function tree(initial: string[], persist = true) {
  return <FavouritesProvider initial={initial} pages={PAGES} ownerId="u1" persist={persist}><Probe /></FavouritesProvider>
}
beforeEach(() => { save.mockReset(); save.mockImplementation(async () => ({ ok: true as const })); toast.error.mockClear() })
afterEach(cleanup)

describe('FavouritesProvider', () => {
  it('toggle adds then removes, saving the whole list for this owner', async () => {
    render(tree([]))
    await act(async () => { fireEvent.click(screen.getByText('t1')) })
    expect(favs()).toBe('/p1')
    expect(save).toHaveBeenLastCalledWith('u1', ['/p1'])
    await act(async () => { fireEvent.click(screen.getByText('t1')) })
    expect(favs()).toBe('')
    expect(save).toHaveBeenLastCalledWith('u1', [])
  })

  it('rapid double toggle while a save is in flight ends un-pinned: one request at a time, in order', async () => {
    let release!: () => void
    save.mockImplementationOnce(async () => { await new Promise<void>((r) => { release = r }); return { ok: true as const } })
    render(tree([]))
    fireEvent.click(screen.getByText('t1'))
    fireEvent.click(screen.getByText('t1'))
    expect(favs()).toBe('')
    // The second write must NOT start while the first is in flight — a
    // concurrent pair could land out of order and restore the pin.
    await act(async () => {})
    expect(save).toHaveBeenCalledTimes(1)
    await act(async () => { release() })
    expect(save.mock.calls.map((c) => c[1])).toEqual([['/p1'], []])
  })

  it('pages narrowed for the same person (access refresh, no remount): hidden pin frees capacity and is not re-saved', async () => {
    const twelve = PAGES.slice(0, 12).map((p) => p.href)
    const { rerender } = render(tree(twelve))
    const narrowed = PAGES.filter((p) => p.href !== '/p1')
    rerender(<FavouritesProvider initial={twelve} pages={narrowed} ownerId="u1" persist><Probe /></FavouritesProvider>)
    expect(favs()!.split(',')).toHaveLength(11)
    await act(async () => { fireEvent.click(screen.getByText('t13')) })
    expect(toast.error).not.toHaveBeenCalled()
    expect(save).toHaveBeenLastCalledWith('u1', [...twelve.slice(1), '/p13'])
  })

  it('toggling an href that is not one of the person’s pages does nothing', async () => {
    render(<FavouritesProvider initial={[]} pages={PAGES.slice(1)} ownerId="u1" persist><Probe /></FavouritesProvider>)
    await act(async () => { fireEvent.click(screen.getByText('t1')) })
    expect(favs()).toBe('')
    expect(save).not.toHaveBeenCalled()
  })

  it('an older failure superseded by a newer successful write does not toast', async () => {
    let failA!: () => void
    save.mockImplementationOnce(async () => { await new Promise<void>((_, rej) => { failA = () => rej(new Error('boom')) }); return { ok: true as const } })
    render(tree([]))
    fireEvent.click(screen.getByText('t1'))   // A in flight
    fireEvent.click(screen.getByText('t2'))   // B queued
    await act(async () => { failA() })
    await act(async () => {})
    expect(save).toHaveBeenCalledTimes(2)
    expect(toast.error).not.toHaveBeenCalled()
  })

  it('the newest write failed → leaving retries it once; nothing unsaved → no write on unmount', async () => {
    save.mockResolvedValueOnce({ error: "Couldn't save your favourites" })
    const { unmount } = render(tree([]))
    await act(async () => { fireEvent.click(screen.getByText('t1')) })
    unmount()
    await act(async () => {})
    expect(save.mock.calls.map((c) => c[1])).toEqual([['/p1'], ['/p1']])

    save.mockClear()
    const second = render(tree([]))
    await act(async () => { fireEvent.click(screen.getAllByText('t1')[0]) })
    second.unmount()
    await act(async () => {})
    expect(save).toHaveBeenCalledTimes(1)
  })

  it('move and remove keep order', async () => {
    render(tree(['/p1', '/p2', '/p3']))
    await act(async () => { fireEvent.click(screen.getByText('m2')) })
    expect(favs()).toBe('/p2,/p1,/p3')
    await act(async () => { fireEvent.click(screen.getByText('r1')) })
    expect(favs()).toBe('/p2,/p3')
  })

  it('a favourite the person can no longer open is hidden, not counted, and dropped on the next save', async () => {
    render(tree(['/gone', '/p1']))
    expect(favs()).toBe('/p1')
    await act(async () => { fireEvent.click(screen.getByText('t2')) })
    expect(save).toHaveBeenLastCalledWith('u1', ['/p1', '/p2'])
  })

  describe('a saved bare-path pin of a page this person only has with an #anchor', () => {
    const G = '/dashboard/reports/guard/guide'
    const ANCHORED = { href: `${G}#for-supervisors`, label: 'Supervisor Guide', sectionKey: null }
    const treeWith = (pages: ReadonlyArray<typeof ANCHORED>, initial: string[]) => (
      <FavouritesProvider initial={initial} pages={pages} ownerId="u1" persist><Probe /></FavouritesProvider>
    )
    it('a supervisor-only viewer keeps it (shown as the anchored page) and the next save writes the anchored href', async () => {
      render(treeWith([ANCHORED, ...PAGES], [G, '/p1']))
      expect(favs()).toBe(`${ANCHORED.href},/p1`)
      await act(async () => { fireEvent.click(screen.getByText('t2')) })
      expect(save).toHaveBeenLastCalledWith('u1', [ANCHORED.href, '/p1', '/p2'])
    })
    it('a guard who still has the bare page keeps the bare pin unchanged', async () => {
      render(treeWith([{ ...ANCHORED, href: G, label: 'Guard Guide' }, ...PAGES], [G, '/p1']))
      expect(favs()).toBe(`${G},/p1`)
      await act(async () => { fireEvent.click(screen.getByText('t2')) })
      expect(save).toHaveBeenLastCalledWith('u1', [G, '/p1', '/p2'])
    })
    it('a bare pin plus the anchored pin collapse to one entry', async () => {
      render(treeWith([ANCHORED, ...PAGES], [G, ANCHORED.href]))
      expect(favs()).toBe(ANCHORED.href)
    })
  })

  it('the 13th pin is refused with a toast', async () => {
    render(tree(PAGES.slice(0, 12).map((p) => p.href)))
    await act(async () => { fireEvent.click(screen.getByText('t13')) })
    expect(favs()!.split(',')).toHaveLength(12)
    expect(save).not.toHaveBeenCalled()
    expect(toast.error).toHaveBeenCalledWith('You can pin up to 12 pages — remove one in Settings → Display.', expect.objectContaining({ id: 'favourites-cap' }))
  })

  it('a failed save toasts once (fixed id) and keeps the on-screen state', async () => {
    save.mockResolvedValueOnce({ error: "Couldn't save your favourites" })
    render(tree([]))
    await act(async () => { fireEvent.click(screen.getByText('t1')) })
    expect(favs()).toBe('/p1')
    expect(toast.error).toHaveBeenCalledWith("Couldn't save your favourites", { id: 'favourites-save' })
  })

  it('a rejected save (retired action id) also toasts and does not throw', async () => {
    save.mockRejectedValueOnce(new Error('Server action not found'))
    render(tree([]))
    await act(async () => { fireEvent.click(screen.getByText('t1')) })
    expect(toast.error).toHaveBeenCalledWith("Couldn't save your favourites", { id: 'favourites-save' })
  })

  it('viewing as someone else: shows their favourites; toggle, move and remove change and save nothing', async () => {
    render(tree(['/p1', '/p2'], false))
    await act(async () => { fireEvent.click(screen.getByText('t2')) })
    await act(async () => { fireEvent.click(screen.getByText('t13')) })
    await act(async () => { fireEvent.click(screen.getByText('m2')) })
    await act(async () => { fireEvent.click(screen.getByText('r1')) })
    expect(favs()).toBe('/p1,/p2')
    expect(save).not.toHaveBeenCalled()
  })

  it('viewing as someone else with 12 pins: a 13th toggle is quiet — no cap toast, no Open Settings', async () => {
    render(tree(PAGES.slice(0, 12).map((p) => p.href), false))
    await act(async () => { fireEvent.click(screen.getByText('t13')) })
    expect(toast.error).not.toHaveBeenCalled()
    expect(save).not.toHaveBeenCalled()
    expect(favs()!.split(',')).toHaveLength(12)
  })

  it('useOptionalFavourites returns the same object across re-renders while nothing changed', () => {
    const seen: unknown[] = []
    function Spy() { seen.push(useOptionalFavourites()); return null }
    const el = () => <FavouritesProvider initial={[]} pages={PAGES} ownerId="u1" persist><Spy /></FavouritesProvider>
    const { rerender } = render(el())
    rerender(el())
    expect(seen.length).toBeGreaterThanOrEqual(2)
    expect(seen[0]).not.toBeNull()
    expect(seen[seen.length - 1]).toBe(seen[0])
  })
})
