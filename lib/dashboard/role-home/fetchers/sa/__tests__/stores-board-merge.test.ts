import { describe, it, expect } from 'vitest'
import { mergeStoresBoard } from '../stores-board-merge'

describe('mergeStoresBoard', () => {
  it('sums sound-off stats across McDo + PS and attaches Other coverage', () => {
    const out = mergeStoresBoard(
      [
        { totalStores: 10, fullCount: 6, partialCount: 3, noneCount: 1 }, // McDo
        { totalStores: 4, fullCount: 4, partialCount: 0, noneCount: 0 },  // PS
      ],
      { total: 5, understaffed: 2 }, // Other (from getSitesBoard)
    )
    expect(out).toEqual({
      totalStores: 14, fullCount: 10, partialCount: 3, noneCount: 1,
      other: { total: 5, understaffed: 2 },
    })
  })

  it('returns zeroed sound-off stats with Other coverage only (Other-only SA)', () => {
    const out = mergeStoresBoard([], { total: 3, understaffed: 3 })
    expect(out).toEqual({
      totalStores: 0, fullCount: 0, partialCount: 0, noneCount: 0,
      other: { total: 3, understaffed: 3 },
    })
  })

  it('returns null Other when the SA has no Other detachments', () => {
    const out = mergeStoresBoard(
      [{ totalStores: 2, fullCount: 1, partialCount: 1, noneCount: 0 }],
      null,
    )
    expect(out).toEqual({
      totalStores: 2, fullCount: 1, partialCount: 1, noneCount: 0, other: null,
    })
  })

  it('handles empty input', () => {
    expect(mergeStoresBoard([], null)).toEqual({
      totalStores: 0, fullCount: 0, partialCount: 0, noneCount: 0, other: null,
    })
  })
})

import { splitBoardDetachments } from '../stores-board-merge'

describe('splitBoardDetachments — which detachments the "Other" coverage line covers', () => {
  const store = (id: string, clientName: string | null, detachmentId: string | null) => ({ id, name: id, clientName, detachmentId })

  it('ordinary SA (parity): a detachment reached by an assignment with no store row stays in Other', () => {
    const r = splitBoardDetachments({
      stores: [store('s-mcdo', 'McDonalds', 'd-mcdo')],
      detachmentIds: ['d-mcdo', 'd-ps-assigned'],
      headBoardDetachmentIds: [],
    })
    expect(r.boardDetIds).toEqual(['d-mcdo'])
    expect(r.otherDetIds).toEqual(['d-ps-assigned'])
  })

  it('PS head whose PS detachments carry NO store rows does not inflate Other', () => {
    const r = splitBoardDetachments({
      stores: [],
      detachmentIds: ['d-ps-1', 'd-ps-2'],
      headBoardDetachmentIds: ['d-ps-1', 'd-ps-2'],
    })
    expect(r.otherDetIds).toEqual([])
    expect(r.boardDetIds.sort()).toEqual(['d-ps-1', 'd-ps-2'])
  })

  it('a head of an Other-bucket client keeps those detachments in Other', () => {
    const r = splitBoardDetachments({ stores: [], detachmentIds: ['d-x'], headBoardDetachmentIds: [] })
    expect(r.otherDetIds).toEqual(['d-x'])
  })
})
