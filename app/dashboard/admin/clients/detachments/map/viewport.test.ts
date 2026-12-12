import { describe, it, expect } from 'vitest'
import { parseViewport, viewportStorageKey } from './viewport'

describe('parseViewport', () => {
  it('round-trips a valid viewport', () => {
    expect(parseViewport(JSON.stringify({ center: [14.55, 121.02], zoom: 12 })))
      .toEqual({ center: [14.55, 121.02], zoom: 12 })
  })
  it('returns null for null / empty', () => {
    expect(parseViewport(null)).toBeNull()
    expect(parseViewport('')).toBeNull()
  })
  it('returns null for malformed JSON', () => {
    expect(parseViewport('{not json')).toBeNull()
  })
  it('returns null when shape is wrong', () => {
    expect(parseViewport(JSON.stringify({ center: [1], zoom: 5 }))).toBeNull()
    expect(parseViewport(JSON.stringify({ center: ['a', 'b'], zoom: 5 }))).toBeNull()
    expect(parseViewport(JSON.stringify({ zoom: 5 }))).toBeNull()
    expect(parseViewport(JSON.stringify({ center: [1, 2] }))).toBeNull()
  })
})

describe('viewportStorageKey', () => {
  it('empty / absent suffix keeps the legacy base key (back-compat)', () => {
    expect(viewportStorageKey()).toBe('detachment-map:viewport')
    expect(viewportStorageKey('')).toBe('detachment-map:viewport')
  })
  it('a filter suffix produces a distinct namespaced key', () => {
    expect(viewportStorageKey('area=ncr&q=cyber')).toBe('detachment-map:viewport:area=ncr&q=cyber')
  })
})
