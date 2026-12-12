import { describe, it, expect } from 'vitest'
import { addressWarnings, isUnplaceableCity, type WarningContext } from './warnings'

const CTX: WarningContext = { sharedCount: 0, detachmentAddress: null, unplaceable: false }
const FULL = { street: 'Blk 4 Lot 2 Mabini St', barangay: 'Lahug', city: 'Cebu City' }

// Each code below catches one way a lazy or made-up address would reach a checker with no hint at all.
describe('addressWarnings', () => {
  it('gives no hint for a complete, unshared address', () => {
    expect(addressWarnings(FULL, CTX)).toEqual([])
  })

  it('city_only: a city and nothing else', () => {
    expect(addressWarnings({ street: null, barangay: '  ', city: 'Cebu City' }, CTX)).toEqual(['city_only'])
  })

  it('no_street: a street under 4 characters, but not on top of city_only', () => {
    expect(addressWarnings({ street: 'a b', barangay: 'Lahug', city: 'Cebu City' }, CTX)).toEqual(['no_street'])
    expect(addressWarnings({ street: null, barangay: 'Lahug', city: 'Cebu City' }, CTX)).toEqual(['no_street'])
    expect(addressWarnings({ street: '', barangay: '', city: 'Cebu City' }, CTX)).toEqual(['city_only'])
  })

  it('shared_street: five other guards is the threshold, four is not', () => {
    expect(addressWarnings(FULL, { ...CTX, sharedCount: 5 })).toEqual(['shared_street'])
    expect(addressWarnings(FULL, { ...CTX, sharedCount: 4 })).toEqual([])
  })

  it('detachment_address: the same as the detachment own address, ignoring case and spaces', () => {
    const det = { line1: '  blk 4  lot 2 MABINI st', line2: 'LAHUG', city: 'cebu city' }
    expect(addressWarnings(FULL, { ...CTX, detachmentAddress: det })).toEqual(['detachment_address'])
    expect(addressWarnings(FULL, { ...CTX, detachmentAddress: { ...det, line2: 'Apas' } })).toEqual([])
    // a detachment with no street on file never matches (two blanks are not "the same address")
    expect(addressWarnings({ street: null, barangay: null, city: 'Cebu City' }, { ...CTX, detachmentAddress: { line1: null, line2: null, city: 'Cebu City' } })).toEqual(['city_only'])
  })

  it('unplaceable: only when the caller says the city is one the map cannot place', () => {
    expect(addressWarnings(FULL, { ...CTX, unplaceable: true })).toEqual(['unplaceable'])
  })

  it('ignores case and spaces when comparing the street with the detachment address', () => {
    const det = { line1: 'BLK 4 LOT 2 MABINI ST', line2: null, city: null }
    expect(addressWarnings({ ...FULL, street: 'blk  4 lot 2   mabini st' }, { ...CTX, detachmentAddress: det })).toEqual(['detachment_address'])
  })
})

describe('isUnplaceableCity', () => {
  it('a blank city and a province in the city field are unplaceable; a real city is not', () => {
    expect(isUnplaceableCity('')).toBe(true)
    expect(isUnplaceableCity('Cavite')).toBe(true)
    expect(isUnplaceableCity('Cebu City')).toBe(false)
  })
})
