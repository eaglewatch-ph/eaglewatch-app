import { describe, it, expect } from 'vitest'
import { renderHook, act } from '@testing-library/react'
import { useRowSelection } from './useRowSelection'

const PAGE = ['a', 'b', 'c', 'd', 'e']

describe('useRowSelection', () => {
  it('toggles a single id on and off', async () => {
    const { result } = renderHook(() => useRowSelection(PAGE))
    await act(async () => { result.current.toggle('b') })
    expect(result.current.count).toBe(1)
    expect(result.current.isSelected('b')).toBe(true)
    await act(async () => { result.current.toggle('b') })
    expect(result.current.count).toBe(0)
  })

  it('shift-click selects the inclusive range from the anchor', async () => {
    const { result } = renderHook(() => useRowSelection(PAGE))
    await act(async () => { result.current.toggle('b') })                  // anchor
    await act(async () => { result.current.toggle('d', { shift: true }) }) // range b..d
    expect(result.current.ids.sort()).toEqual(['b', 'c', 'd'])
  })

  it('togglePage adds/removes a set of ids', async () => {
    const { result } = renderHook(() => useRowSelection(PAGE))
    await act(async () => { result.current.togglePage(PAGE, true) })
    expect(result.current.allOnPageSelected).toBe(true)
    expect(result.current.someOnPageSelected).toBe(false)
    await act(async () => { result.current.togglePage(PAGE, false) })
    expect(result.current.count).toBe(0)
  })

  it('someOnPageSelected is true on a partial selection', async () => {
    const { result } = renderHook(() => useRowSelection(PAGE))
    await act(async () => { result.current.toggle('a') })
    expect(result.current.someOnPageSelected).toBe(true)
    expect(result.current.allOnPageSelected).toBe(false)
  })

  it('setAll replaces the selection; clear empties it', async () => {
    const { result } = renderHook(() => useRowSelection(PAGE))
    await act(async () => { result.current.setAll(['x', 'y', 'z']) })
    expect(result.current.count).toBe(3)
    await act(async () => { result.current.clear() })
    expect(result.current.count).toBe(0)
  })

  it('resets when the page ids change (pagination / filter)', async () => {
    const { result, rerender } = renderHook(({ ids }) => useRowSelection(ids), {
      initialProps: { ids: PAGE },
    })
    await act(async () => { result.current.toggle('a') })
    expect(result.current.count).toBe(1)
    rerender({ ids: ['f', 'g', 'h'] })
    expect(result.current.count).toBe(0)
  })

  it('shift ranges follow rangeOrder (the on-screen order) when given', async () => {
    // Members in server order; the table shows them sorted as c, a, e, b, d.
    const { result } = renderHook(() => useRowSelection(PAGE, ['c', 'a', 'e', 'b', 'd']))
    await act(async () => { result.current.toggle('a') })                  // anchor
    await act(async () => { result.current.toggle('b', { shift: true }) }) // on screen: a, e, b
    expect(result.current.ids.sort()).toEqual(['a', 'b', 'e'])
  })

  it('re-sorting the same rows keeps the selection', async () => {
    const { result, rerender } = renderHook(({ ids }) => useRowSelection(ids), {
      initialProps: { ids: PAGE },
    })
    await act(async () => { result.current.toggle('a') })
    rerender({ ids: [...PAGE].reverse() })
    expect(result.current.count).toBe(1)
  })

  it('a changed row set still resets, even when the size is the same', async () => {
    const { result, rerender } = renderHook(({ ids }) => useRowSelection(ids), {
      initialProps: { ids: PAGE },
    })
    await act(async () => { result.current.toggle('a') })
    rerender({ ids: ['a', 'b', 'c', 'd', 'z'] })
    expect(result.current.count).toBe(0)
  })

  describe('keepOnNextReset', () => {
    const setup = async () => {
      const hook = renderHook(({ ids }) => useRowSelection(ids), { initialProps: { ids: PAGE } })
      await act(async () => { hook.result.current.setAll(['b', 'c']) })
      return hook
    }

    it('the next membership reset keeps only the kept ids that are still in the new row set', async () => {
      const { result, rerender } = await setup()
      await act(async () => { result.current.keepOnNextReset(['b', 'c']) })
      rerender({ ids: ['a', 'b', 'd'] }) // c left the section
      expect(result.current.ids).toEqual(['b'])
    })

    it('dropKeep cancels a pending keep without touching the selection: the next reset empties it', async () => {
      const { result, rerender } = await setup()
      await act(async () => { result.current.keepOnNextReset(['b', 'c']) })
      await act(async () => { result.current.dropKeep() })
      expect(result.current.ids.sort()).toEqual(['b', 'c'])
      rerender({ ids: ['b', 'c', 'x'] })
      expect(result.current.count).toBe(0)
    })

    it('is one-shot: the reset after the next one empties the selection', async () => {
      const { result, rerender } = await setup()
      await act(async () => { result.current.keepOnNextReset(['b', 'c']) })
      rerender({ ids: ['b', 'c', 'x'] })
      expect(result.current.ids.sort()).toEqual(['b', 'c'])
      rerender({ ids: ['b', 'c', 'y'] })
      expect(result.current.count).toBe(0)
    })

    it.each([
      ['toggle', (r: ReturnType<typeof useRowSelection>) => r.toggle('a')],
      ['togglePage', (r: ReturnType<typeof useRowSelection>) => r.togglePage(['a'], true)],
      ['setAll', (r: ReturnType<typeof useRowSelection>) => r.setAll(['b'])],
      ['clear', (r: ReturnType<typeof useRowSelection>) => r.clear()],
    ])('a stale keep is dropped by %s, so a later reset empties the selection', async (_n, act1) => {
      const { result, rerender } = await setup()
      await act(async () => { result.current.keepOnNextReset(['b', 'c']) })
      await act(async () => { act1(result.current) })
      rerender({ ids: ['b', 'c', 'x'] })
      expect(result.current.count).toBe(0)
    })

    it('without a keep, a membership change still empties the selection (existing callers unchanged)', async () => {
      const { result, rerender } = await setup()
      rerender({ ids: ['b', 'c', 'x'] })
      expect(result.current.count).toBe(0)
    })
  })

  describe('keepOnMembershipChange (opt-in)', () => {
    const opts = { keepOnMembershipChange: true }
    const setup = async () => {
      const hook = renderHook(({ ids }) => useRowSelection(ids, undefined, opts), { initialProps: { ids: PAGE } })
      await act(async () => { hook.result.current.setAll(['b', 'c']) })
      return hook
    }

    it('keeps ticked rows still present, drops ones that left, and does not tick new rows', async () => {
      // Catches: a server refresh wiping the ticks the user made on rows that are still on screen.
      const { result, rerender } = await setup()
      rerender({ ids: ['a', 'b', 'd', 'x'] }) // c left; x is new
      expect(result.current.ids).toEqual(['b'])
    })

    it('adds pending-keep ids that are present, alongside the kept ticks', async () => {
      const { result, rerender } = await setup()
      await act(async () => { result.current.keepOnNextReset(['d', 'zz']) })
      rerender({ ids: ['a', 'b', 'd'] })
      expect(result.current.ids.sort()).toEqual(['b', 'd'])
    })

    it('a tick made between the keep and the reset is not lost (the updater reads the latest selection)', async () => {
      const { result, rerender } = await setup()
      await act(async () => { result.current.toggle('a') })
      rerender({ ids: ['a', 'b', 'x'] })
      expect(result.current.ids.sort()).toEqual(['a', 'b'])
    })

    it('without the opt-in the reset still empties (the other hook users are unchanged)', async () => {
      const hook = renderHook(({ ids }) => useRowSelection(ids), { initialProps: { ids: PAGE } })
      await act(async () => { hook.result.current.setAll(['b', 'c']) })
      hook.rerender({ ids: ['a', 'b', 'd'] })
      expect(hook.result.current.count).toBe(0)
    })
  })
})
