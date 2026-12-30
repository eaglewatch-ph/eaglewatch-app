import { describe, it, expect, afterEach, vi } from 'vitest'
import { act, render, cleanup } from '@testing-library/react'
import { ScrollHintRow } from '../ScrollHintRow'

afterEach(() => { cleanup(); vi.unstubAllGlobals() })

describe('ScrollHintRow', () => {
  // A tab badge that loads late widens the content while the scroller keeps its size: unless the children are observed
  // too, the "there is more to scroll" fade never appears.
  it('shows the fade when a child widens after mount', async () => {
    const observed: Element[] = []
    let resized = () => {}
    vi.stubGlobal('ResizeObserver', class {
      constructor(cb: () => void) { resized = cb }
      observe(el: Element) { observed.push(el) }
      disconnect() {}
    })
    const { container, queryByText, getByTestId } = render(<ScrollHintRow><div data-testid="tabs" /></ScrollHintRow>)
    const scroller = container.querySelector('.overflow-x-auto')!
    expect(queryByText('Scroll →')).toBeNull()

    expect(observed).toContain(getByTestId('tabs'))
    Object.defineProperty(scroller, 'scrollWidth', { value: 500 })
    Object.defineProperty(scroller, 'clientWidth', { value: 300 })
    await act(async () => resized())

    expect(queryByText('Scroll →')).not.toBeNull()
  })
})
