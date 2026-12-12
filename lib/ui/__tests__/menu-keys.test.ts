/**
 * @vitest-environment jsdom
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { moveMenuFocus } from '../menu-keys'

let items: HTMLElement[]
beforeEach(() => {
  document.body.innerHTML = '<button id="a">a</button><button id="b">b</button><button id="c">c</button>'
  items = ['a', 'b', 'c'].map((id) => document.getElementById(id) as HTMLElement)
})
afterEach(() => { document.body.innerHTML = '' })

describe('moveMenuFocus', () => {
  it('ArrowDown from no item focuses the first', () => {
    expect(moveMenuFocus('ArrowDown', items)).toBe(true)
    expect(document.activeElement).toBe(items[0])
  })
  it('ArrowDown moves forward and wraps from the last to the first', () => {
    items[1].focus()
    moveMenuFocus('ArrowDown', items)
    expect(document.activeElement).toBe(items[2])
    moveMenuFocus('ArrowDown', items)
    expect(document.activeElement).toBe(items[0])
  })
  it('ArrowUp moves back and wraps from the first to the last', () => {
    items[1].focus()
    moveMenuFocus('ArrowUp', items)
    expect(document.activeElement).toBe(items[0])
    moveMenuFocus('ArrowUp', items)
    expect(document.activeElement).toBe(items[2])
  })
  it('ArrowUp from no item focuses the last', () => {
    expect(moveMenuFocus('ArrowUp', items)).toBe(true)
    expect(document.activeElement).toBe(items[2])
  })
  it('Home and End jump to the ends', () => {
    items[1].focus()
    expect(moveMenuFocus('End', items)).toBe(true)
    expect(document.activeElement).toBe(items[2])
    expect(moveMenuFocus('Home', items)).toBe(true)
    expect(document.activeElement).toBe(items[0])
  })
  it('ignores other keys and empty lists, moving nothing', () => {
    items[1].focus()
    expect(moveMenuFocus('x', items)).toBe(false)
    expect(document.activeElement).toBe(items[1])
    expect(moveMenuFocus('ArrowDown', [])).toBe(false)
  })
})
