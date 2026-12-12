/**
 * @vitest-environment jsdom
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { focusFirstAvailable, canTakeFocus } from '../focus-fallback'

let hidden: Set<Element>
beforeEach(() => {
  hidden = new Set()
  vi.spyOn(Element.prototype, 'getClientRects').mockImplementation(function (this: Element) {
    return (hidden.has(this) ? [] : [{}]) as unknown as DOMRectList
  })
  document.body.innerHTML = '<main id="main-content" tabindex="-1"></main><button id="a">a</button><button id="b" disabled>b</button>'
})
afterEach(() => { vi.restoreAllMocks(); document.body.innerHTML = '' })
const $ = (id: string) => document.getElementById(id) as HTMLElement

describe('focusFirstAvailable', () => {
  it('focuses the first connected, visible, enabled candidate', () => {
    expect(focusFirstAvailable([$('a')])).toBe($('a'))
    expect(document.activeElement).toBe($('a'))
  })
  it('skips disabled, hidden and detached candidates, then falls back to #main-content', () => {
    const detached = document.createElement('button')
    hidden.add($('a'))
    expect(focusFirstAvailable([detached, $('b'), $('a')])).toBe($('main-content'))
    expect(document.activeElement).toBe($('main-content'))
  })
  it('canTakeFocus is false for null', () => expect(canTakeFocus(null)).toBe(false))
})
