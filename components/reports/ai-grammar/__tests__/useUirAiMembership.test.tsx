import { describe, it, expect, vi } from 'vitest'
import { renderHook, act } from '@testing-library/react'
import { useUirAiMembership } from '../useUirAiMembership'

const setup = (active = true) => {
  const refresh = vi.fn()
  const ids = ['a', 'b']
  const view = renderHook((p: { active: boolean; props: unknown }) => useUirAiMembership({ active: p.active, serverIds: ids, serverProps: p.props, refresh }), { initialProps: { active, props: {} } })
  return { refresh, view }
}

describe('useUirAiMembership', () => {
  // MUTATION: drop the `n > 0` removal branch -> red.
  it('a push with n > 0 removes the row again, whatever generation added it', async () => {
    const { view } = setup()
    await act(async () => { view.result.current.onPush('a', 0, true, 'ready') })
    expect([...view.result.current.gone.keys()]).toEqual(['a'])
    await act(async () => { view.result.current.onPush('a', 2, true, 'ready') })
    expect(view.result.current.gone.size).toBe(0)
  })
  it('an id outside the server list is never added (the filter only drops rows it showed)', async () => {
    const { view, refresh } = setup()
    await act(async () => { view.result.current.onPush('zzz', 0, true, 'ready') })
    expect(view.result.current.gone.size).toBe(0)
    expect(refresh).not.toHaveBeenCalled()
  })
  // MUTATION: drop the source check -> red.
  it('a denied push changes nothing and starts no refresh', async () => {
    const { view, refresh } = setup()
    await act(async () => { view.result.current.onPush('a', 0, true, 'denied') })
    expect(view.result.current.gone.size).toBe(0)
    expect(refresh).not.toHaveBeenCalled()
  })
  it('inactive: nothing tracked, nothing refreshed', async () => {
    const { view, refresh } = setup(false)
    await act(async () => { view.result.current.onPush('a', 0, true, 'ready') })
    expect(view.result.current.gone.size).toBe(0)
    expect(refresh).not.toHaveBeenCalled()
  })
  it('turning the filter off forgets every hidden row', async () => {
    const { view } = setup()
    await act(async () => { view.result.current.onPush('a', 0, true, 'ready') })
    view.rerender({ active: false, props: {} })
    expect(view.result.current.gone.size).toBe(0)
  })
  it('new props landing after the refresh it started retire the row, and a later row is tracked afresh', async () => {
    const { view } = setup()
    await act(async () => { view.result.current.onPush('a', 0, true, 'ready') })
    view.rerender({ active: true, props: {} })   // the refresh it started lands
    expect(view.result.current.gone.size).toBe(0)
    await act(async () => { view.result.current.onPush('b', 0, true, 'ready') })
    expect(view.result.current.gone.has('b')).toBe(true)
  })
})
