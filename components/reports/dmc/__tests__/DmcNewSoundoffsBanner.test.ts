// The "new sound-offs" pill must light for a newly filed no-post Day-Off (detachment_id null, store = the guard's home store), which the grids
// show read-only under the home store's site (#3024) - and only for a home store the grid covers.
import { describe, it, expect } from 'vitest'
import { soundoffAffectsGrid } from '../DmcNewSoundoffsBanner'

const sites = new Set(['siteA'])
const homeStores = new Set(['storeA'])

describe('soundoffAffectsGrid', () => {
  it('counts a no-post Day-Off whose home store is in scope (the pill stayed silent before)', () => {
    expect(soundoffAffectsGrid({ type: 'day_off', detachment_id: null, store_id: 'storeA' }, sites, homeStores)).toBe(true)
  })

  it('ignores a no-post Day-Off for a store outside the grid, a non-Day-Off without a post, and any row when no home stores are given', () => {
    expect(soundoffAffectsGrid({ type: 'day_off', detachment_id: null, store_id: 'storeZ' }, sites, homeStores)).toBe(false)
    expect(soundoffAffectsGrid({ type: 'start', detachment_id: null, store_id: 'storeA' }, sites, homeStores)).toBe(false)
    expect(soundoffAffectsGrid({ type: 'day_off', detachment_id: null, store_id: 'storeA' }, sites, new Set())).toBe(false)
  })

  it('keeps counting a normal post sound-off by its detachment only', () => {
    expect(soundoffAffectsGrid({ type: 'start', detachment_id: 'siteA', store_id: 'storeZ' }, sites, homeStores)).toBe(true)
    expect(soundoffAffectsGrid({ type: 'start', detachment_id: 'siteB', store_id: 'storeA' }, sites, homeStores)).toBe(false)
  })
})
