import { describe, it, expect } from 'vitest'
import { resolveLoaderClients } from '../clients'

describe('resolveLoaderClients', () => {
  it("all → the SA's McDo/PS clients only", () => {
    expect(resolveLoaderClients('all', ['McDonalds', 'Planet Sports', 'Other'])).toEqual(['McDonalds', 'Planet Sports'])
  })
  it('specific client → just that one when available', () => {
    expect(resolveLoaderClients('McDonalds', ['McDonalds', 'Other'])).toEqual(['McDonalds'])
  })
  it('specific client not assigned → empty', () => {
    expect(resolveLoaderClients('Planet Sports', ['McDonalds'])).toEqual([])
  })
  it('Other → empty (no loader)', () => {
    expect(resolveLoaderClients('Other', ['McDonalds', 'Other'])).toEqual([])
  })
})
