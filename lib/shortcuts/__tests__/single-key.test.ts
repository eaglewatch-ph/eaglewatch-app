// @vitest-environment jsdom
import { afterEach, describe, expect, it } from 'vitest'
import { isCharacterKey, isTypingTarget, shouldIgnoreShortcutKey } from '../single-key'

afterEach(() => { document.body.innerHTML = '' })

/** A keydown dispatched from `target`, so e.target / bubbling behave as in a browser. */
function key(init: KeyboardEventInit & { key: string }, target: Element = document.body, prevent = false): KeyboardEvent {
  let captured!: KeyboardEvent
  const onKey = (ev: Event) => { captured = ev as KeyboardEvent; if (prevent) ev.preventDefault() }
  window.addEventListener('keydown', onKey)
  target.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, cancelable: true, ...init }))
  window.removeEventListener('keydown', onKey)
  return captured
}

describe('shouldIgnoreShortcutKey', () => {
  it('lets a bare key on the page through', () => {
    expect(shouldIgnoreShortcutKey(key({ key: 'j' }))).toBe(false)
  })

  it.each(['metaKey', 'ctrlKey', 'altKey'] as const)('ignores %s chords', (mod) => {
    expect(shouldIgnoreShortcutKey(key({ key: 'j', [mod]: true }))).toBe(true)
  })

  it('allows Shift by default (? needs it) and ignores it with blockShift', () => {
    const e = key({ key: '?', shiftKey: true })
    expect(shouldIgnoreShortcutKey(e)).toBe(false)
    expect(shouldIgnoreShortcutKey(e, { blockShift: true })).toBe(true)
  })

  it.each(['input', 'textarea', 'select'])('ignores a key typed into <%s>', (tag) => {
    const el = document.body.appendChild(document.createElement(tag))
    expect(shouldIgnoreShortcutKey(key({ key: 'j' }, el))).toBe(true)
  })

  it('ignores a key typed into a contentEditable element', () => {
    const el = document.body.appendChild(document.createElement('div'))
    // jsdom has no layout-based isContentEditable; define it as a browser reports it.
    Object.defineProperty(el, 'isContentEditable', { value: true })
    expect(shouldIgnoreShortcutKey(key({ key: 'j' }, el))).toBe(true)
  })

  it('ignores a key inside an open [role="menu"], and honours ignoreMenus: false', () => {
    document.body.innerHTML = '<div role="menu"><button id="b">x</button></div>'
    const e = key({ key: 'a' }, document.getElementById('b')!)
    expect(shouldIgnoreShortcutKey(e)).toBe(true)
    expect(shouldIgnoreShortcutKey(e, { ignoreMenus: false })).toBe(false)
  })

  it.each([
    ['aria-modal', '<div aria-modal="true"></div>'],
    ['open Radix dialog', '<div role="dialog" data-state="open"></div>'],
    ['open Radix alertdialog', '<div role="alertdialog" data-state="open"></div>'],
  ])('ignores while a modal is open (%s), and honours ignoreModals: false', (_n, html) => {
    document.body.innerHTML = html
    const e = key({ key: 'j' })
    expect(shouldIgnoreShortcutKey(e)).toBe(true)
    expect(shouldIgnoreShortcutKey(e, { ignoreModals: false })).toBe(false)
  })

  it('ownModalSelector: the surface\'s own dialog does not block, a dialog over it still does', () => {
    document.body.innerHTML = '<div role="dialog" data-state="open" data-slot="own"></div>'
    const own = { ownModalSelector: '[data-slot="own"]' }
    expect(shouldIgnoreShortcutKey(key({ key: 'ArrowRight' }), own)).toBe(false)
    document.body.insertAdjacentHTML('beforeend', '<div role="dialog" aria-modal="true"></div>')
    expect(shouldIgnoreShortcutKey(key({ key: 'ArrowRight' }), own)).toBe(true)
  })

  it('a bare role="dialog" banner, or a closed Radix dialog, is not a modal', () => {
    document.body.innerHTML = '<div role="dialog"></div><div role="dialog" data-state="closed"></div>'
    expect(shouldIgnoreShortcutKey(key({ key: 'j' }))).toBe(false)
  })

  it('ignores a key something else already handled, and honours ignoreDefaultPrevented: false', () => {
    const e = key({ key: 'j' }, document.body, true)
    expect(e.defaultPrevented).toBe(true)
    expect(shouldIgnoreShortcutKey(e)).toBe(true)
    expect(shouldIgnoreShortcutKey(e, { ignoreDefaultPrevented: false })).toBe(false)
  })
})

describe('isTypingTarget', () => {
  it('is false for null and plain elements', () => {
    expect(isTypingTarget(null)).toBe(false)
    expect(isTypingTarget(document.createElement('button'))).toBe(false)
  })
})

describe('isCharacterKey', () => {
  it.each(['j', 'J', '3', '/', '[', ']', '?', 'F', '⌘'])('%s is a character key', (k) => {
    expect(isCharacterKey(k)).toBe(true)
  })
  it.each(['ArrowLeft', 'ArrowDown', 'Enter', 'Escape', 'Tab', 'Home', 'End', 'F1', 'Backspace', 'Shift', 'Dead', ''])('%s is not', (k) => {
    expect(isCharacterKey(k)).toBe(false)
  })
})
