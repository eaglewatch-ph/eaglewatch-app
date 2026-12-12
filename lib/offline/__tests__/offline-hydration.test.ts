import { describe, it, expect } from 'vitest'
import { choosePickerPool } from '../offline-hydration'

describe('choosePickerPool', () => {
  const prop = [{ id: 'a' }, { id: 'b' }]
  const cached = [{ id: 'c' }]

  it('online with a non-empty server prop → use the fresh server prop', () => {
    expect(choosePickerPool(prop, cached, true)).toBe(prop)
  })
  it('offline with a cache → prefer the IDB cache over the stale baked prop', () => {
    expect(choosePickerPool(prop, cached, false)).toBe(cached)
  })
  it('empty server prop (online) → fall back to the cache (original PR5b behavior)', () => {
    expect(choosePickerPool([], cached, true)).toBe(cached)
  })
  it('offline with no cache → use the prop (stale beats nothing)', () => {
    expect(choosePickerPool(prop, [], false)).toBe(prop)
  })
  it('empty everywhere → returns the (empty) prop', () => {
    const empty: { id: string }[] = []
    expect(choosePickerPool(empty, [], false)).toBe(empty)
  })
  it('clientScoped forms force online-mode selection (keep the client-correct baked prop offline)', () => {
    // A client-scoped picker passes `online || clientScoped` as the 3rd arg.
    // Offline + clientScoped === passing `true`: a non-empty baked prop wins,
    // so we never replace the client-filtered list with the full IDB roster.
    expect(choosePickerPool(prop, cached, true)).toBe(prop)
    // ...but an empty baked prop still falls back to the cache.
    expect(choosePickerPool([], cached, true)).toBe(cached)
  })
})
