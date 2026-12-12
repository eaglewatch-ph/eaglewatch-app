/**
 * @vitest-environment jsdom
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, renderHook } from '@testing-library/react'
import { renderToString } from 'react-dom/server'
import { createElement } from 'react'
import { onPageVisibilityChange, usePageVisible } from './use-page-visible'

function setVisibility(state: 'visible' | 'hidden') {
  Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => state })
  document.dispatchEvent(new Event('visibilitychange'))
}
afterEach(() => {
  delete (document as unknown as Record<string, unknown>).visibilityState
  vi.restoreAllMocks()
})

describe('onPageVisibilityChange', () => {
  it('reports the state on every change and the remover stops it', () => {
    const cb = vi.fn()
    const off = onPageVisibilityChange(cb)
    setVisibility('hidden')
    setVisibility('visible')
    expect(cb.mock.calls).toEqual([['hidden'], ['visible']])
    off()
    setVisibility('hidden')
    expect(cb).toHaveBeenCalledTimes(2)
  })
})

describe('usePageVisible', () => {
  it('is "visible" on the server even when the document is hidden (SSR-safe initial value)', () => {
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'hidden' })
    const Probe = () => createElement('span', null, usePageVisible())
    expect(renderToString(createElement(Probe))).toContain('visible')
  })

  it('returns the current state and follows changes', async () => {
    const { result } = renderHook(() => usePageVisible())
    expect(result.current).toBe('visible')
    await act(async () => { setVisibility('hidden') })
    expect(result.current).toBe('hidden')
    await act(async () => { setVisibility('visible') })
    expect(result.current).toBe('visible')
  })

  it('calls onHidden / onVisible once per change (positional: onVisible, onHidden)', async () => {
    const onHidden = vi.fn()
    const onVisible = vi.fn()
    renderHook(() => usePageVisible(onVisible, onHidden))
    await act(async () => { setVisibility('hidden') })
    expect(onHidden).toHaveBeenCalledTimes(1)
    expect(onVisible).not.toHaveBeenCalled()
    await act(async () => { setVisibility('visible') })
    expect(onVisible).toHaveBeenCalledTimes(1)
    expect(onHidden).toHaveBeenCalledTimes(1)
  })

  it('omitting either callback is fine', async () => {
    const onHidden = vi.fn()
    renderHook(() => usePageVisible(undefined, onHidden))
    await act(async () => { setVisibility('visible') })
    await act(async () => { setVisibility('hidden') })
    expect(onHidden).toHaveBeenCalledTimes(1)
  })

  it('fresh inline closures every render never resubscribe, and the LATEST callback is the one called', async () => {
    const first = vi.fn()
    const second = vi.fn()
    // Inline arrows: a new function identity on every render, exactly how callers pass them.
    const { rerender } = renderHook(({ cb }) => usePageVisible(() => cb(), () => cb()), { initialProps: { cb: first } })
    const add = vi.spyOn(document, 'addEventListener')
    const remove = vi.spyOn(document, 'removeEventListener')
    rerender({ cb: second })
    rerender({ cb: second })
    rerender({ cb: second })
    const isVis = (c: unknown[]) => c[0] === 'visibilitychange'
    expect(add.mock.calls.filter(isVis)).toHaveLength(0) // no new listener after the first mount
    expect(remove.mock.calls.filter(isVis)).toHaveLength(0) // and none torn down
    await act(async () => { setVisibility('visible') })
    expect(second).toHaveBeenCalledTimes(1)
    expect(first).not.toHaveBeenCalled()
  })

  it('removes its listeners on unmount (nothing is called afterwards)', () => {
    const onVisible = vi.fn()
    const removed = vi.spyOn(document, 'removeEventListener')
    const { unmount } = renderHook(() => usePageVisible(onVisible))
    unmount()
    expect(removed.mock.calls.some((c) => c[0] === 'visibilitychange')).toBe(true)
    setVisibility('visible')
    expect(onVisible).not.toHaveBeenCalled()
  })
})
