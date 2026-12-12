import { describe, it, expect } from 'vitest'
import { clientBucket, deriveSaClients } from '../scope'

describe('clientBucket', () => {
  it('maps canonical names + falls back to Other', () => {
    expect(clientBucket('McDonalds')).toBe('McDonalds')
    expect(clientBucket('Planet Sports')).toBe('Planet Sports')
    expect(clientBucket('Manulife')).toBe('Other')
    expect(clientBucket(null)).toBe('Other')
  })
})

describe('deriveSaClients', () => {
  it('returns tiles in canonical order, deduped', () => {
    expect(deriveSaClients(['Planet Sports', 'McDonalds', 'McDonalds'])).toEqual(['McDonalds', 'Planet Sports'])
  })
  it('includes Other for non-McDo/PS names', () => {
    expect(deriveSaClients(['McDonalds', 'Accenture'])).toEqual(['McDonalds', 'Other'])
  })
  it('empty in → empty out', () => {
    expect(deriveSaClients([])).toEqual([])
  })
})

import { detachmentIdsForClientFilter } from '../scope'

describe('detachmentIdsForClientFilter', () => {
  const stores = [
    { clientName: 'McDonalds', detachmentId: 'd-mcdo' },
    { clientName: 'Planet Sports', detachmentId: null }, // PS stores carry no detachment
  ]
  const detachmentClients = { 'd-mcdo': 'McDonalds', 'd-ps': 'Planet Sports', 'd-oth': 'Manulife', 'd-none': null }
  const detachmentIds = ['d-mcdo', 'd-ps', 'd-oth', 'd-none']
  const args = (clientFilter: 'all' | 'McDonalds' | 'Planet Sports' | 'Other') => ({ clientFilter, detachmentIds, stores, detachmentClients })

  it("'all' returns the scope untouched", () => {
    expect(detachmentIdsForClientFilter(args('all'))).toBe(detachmentIds)
  })
  it('Planet Sports takes the PS detachment from the client map when no store row names one', () => {
    expect(detachmentIdsForClientFilter(args('Planet Sports'))).toEqual(['d-ps'])
  })
  it('McDonalds excludes it; Other takes non-McDo/PS and client-less detachments', () => {
    expect(detachmentIdsForClientFilter(args('McDonalds'))).toEqual(['d-mcdo'])
    expect(detachmentIdsForClientFilter(args('Other'))).toEqual(['d-oth', 'd-none'])
  })
  it('only ids inside the scope are returned (a map entry outside detachmentIds is ignored), deduped', () => {
    const out = detachmentIdsForClientFilter({
      clientFilter: 'McDonalds', detachmentIds: ['d-mcdo'], stores,
      detachmentClients: { 'd-mcdo': 'McDonalds', 'd-stray': 'McDonalds' },
    })
    expect(out).toEqual(['d-mcdo'])
  })
})
