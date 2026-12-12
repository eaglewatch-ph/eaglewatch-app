import { describe, it, expect } from 'vitest'
import { resolveCiRecipients } from './ci-recipients'

describe('resolveCiRecipients (override-replaces)', () => {
  it('uses the site list when non-empty (ignores client)', () => {
    expect(resolveCiRecipients({ site: ['a@x.com'], client: ['b@y.com'] })).toEqual(['a@x.com'])
  })
  it('falls back to the client list when site is empty', () => {
    expect(resolveCiRecipients({ site: [], client: ['b@y.com'] })).toEqual(['b@y.com'])
  })
  it('falls back when site is null/undefined', () => {
    expect(resolveCiRecipients({ site: null, client: ['b@y.com'] })).toEqual(['b@y.com'])
    expect(resolveCiRecipients({ site: undefined, client: ['b@y.com'] })).toEqual(['b@y.com'])
  })
  it('trims and drops blanks on both sides', () => {
    expect(resolveCiRecipients({ site: ['  ', ''], client: [' c@z.com '] })).toEqual(['c@z.com'])
  })
  it('returns [] when both empty', () => {
    expect(resolveCiRecipients({ site: [], client: null })).toEqual([])
  })
})
