/**
 * @vitest-environment jsdom
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { revealInScroller } from '../reveal-in-scroller'

// jsdom has no layout: give the scroller and the target fixed boxes.
function box(el: Element, top: number, height: number) {
  vi.spyOn(el, 'getBoundingClientRect').mockReturnValue({ top, bottom: top + height, height } as DOMRect)
}
function setup(targetTop: number, scrollTop = 0) {
  const scroller = document.createElement('nav')
  const target = document.createElement('a')
  scroller.appendChild(target)
  scroller.scrollTop = scrollTop
  box(scroller, 100, 400) // visible band 100–500
  box(target, targetTop, 40)
  return { scroller, target }
}
afterEach(() => vi.restoreAllMocks())

describe('revealInScroller', () => {
  it('leaves the scroll alone when the target is already fully visible', () => {
    const { scroller, target } = setup(300, 50)
    expect(revealInScroller(scroller, target)).toBe(false)
    expect(scroller.scrollTop).toBe(50)
  })

  it('centres a target below the visible band', () => {
    const { scroller, target } = setup(900, 50)
    expect(revealInScroller(scroller, target)).toBe(true)
    // 900 − 100 = 800 below the band's top; centring leaves (400 − 40) / 2 = 180 above it.
    expect(scroller.scrollTop).toBe(50 + 800 - 180)
  })

  it('centres a target above the visible band, never below 0', () => {
    const { scroller, target } = setup(20, 600)
    expect(revealInScroller(scroller, target)).toBe(true)
    expect(scroller.scrollTop).toBe(600 - 80 - 180)
    const top = setup(60, 10)
    revealInScroller(top.scroller, top.target)
    expect(top.scroller.scrollTop).toBe(0)
  })

  it('a target cut off at the bottom edge counts as hidden', () => {
    const { scroller, target } = setup(480, 0)
    expect(revealInScroller(scroller, target)).toBe(true)
  })
})
