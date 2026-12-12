import { describe, expect, it, vi } from 'vitest'
import { createKeyedRegistry, emptyRegistrySnapshot } from '../keyed-registry'

describe('createKeyedRegistry', () => {
  it('adds, replaces and removes entries, notifying each subscriber', () => {
    const reg = createKeyedRegistry<string>()
    const listener = vi.fn()
    reg.subscribe(listener)
    reg.set('a', 'one')
    reg.set('a', 'two')
    reg.set('b', 'three')
    expect(reg.getSnapshot()).toEqual({ a: 'two', b: 'three' })
    reg.set('a', null)
    expect(reg.getSnapshot()).toEqual({ b: 'three' })
    expect(listener).toHaveBeenCalledTimes(4)
  })

  it('keeps the same snapshot and stays quiet when nothing changed', () => {
    const reg = createKeyedRegistry<string>()
    const listener = vi.fn()
    reg.subscribe(listener)
    const value = 'same'
    reg.set('a', value)
    const snap = reg.getSnapshot()
    reg.set('a', value)
    reg.set('missing', null)
    expect(reg.getSnapshot()).toBe(snap)
    expect(listener).toHaveBeenCalledTimes(1)
  })

  it('stops notifying after unsubscribe', () => {
    const reg = createKeyedRegistry<number>()
    const listener = vi.fn()
    const off = reg.subscribe(listener)
    off()
    reg.set('a', 1)
    expect(listener).not.toHaveBeenCalled()
  })

  it('starts from the shared empty snapshot the server render uses', () => {
    expect(createKeyedRegistry<number>().getSnapshot()).toBe(emptyRegistrySnapshot<number>())
  })
})
