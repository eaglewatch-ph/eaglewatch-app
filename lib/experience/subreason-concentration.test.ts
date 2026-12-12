import { describe, expect, it } from 'vitest'
import { subReasonConcentration, UNASSIGNED_BUCKET, NO_CLIENT_BUCKET } from './subreason-concentration'

const detToClient = new Map([
  ['d1', { id: 'c1', name: 'Eton' }],
  ['d2', { id: 'c1', name: 'Eton' }],
  ['d3', { id: 'c2', name: 'ABSI' }],
])

describe('subReasonConcentration', () => {
  it('rolls up by detachment and by client, count desc then label', () => {
    const rows = [
      { detachmentId: 'd1', detachment: 'Store 126' },
      { detachmentId: 'd1', detachment: 'Store 126' },
      { detachmentId: 'd2', detachment: 'Eton Cyberpod' },
      { detachmentId: 'd3', detachment: 'ANE' },
    ]
    const out = subReasonConcentration(rows, detToClient)
    expect(out.byDetachment.map(r => [r.label, r.count])).toEqual([
      ['Store 126', 2], ['ANE', 1], ['Eton Cyberpod', 1],
    ])
    // d1+d2 share Eton → client rollup differs from the det rollup
    expect(out.byClient.map(r => [r.label, r.count])).toEqual([
      ['Eton', 3], ['ABSI', 1],
    ])
  })

  it('buckets null detachments and unmapped clients as synthetic (unlinkable) rows', () => {
    const out = subReasonConcentration(
      [
        { detachmentId: null, detachment: 'whatever' },
        { detachmentId: 'd9', detachment: 'Orphan Site' }, // no client mapping
      ],
      detToClient,
    )
    expect(out.byDetachment.find(r => r.id === UNASSIGNED_BUCKET)?.label).toBe('Unassigned')
    expect(out.byClient.filter(r => r.id === NO_CLIENT_BUCKET)[0]?.count).toBe(2)
  })

  it('caps each rollup at 6 rows', () => {
    const rows = Array.from({ length: 10 }, (_, i) => ({ detachmentId: `d${i}`, detachment: `Site ${i}` }))
    const out = subReasonConcentration(rows, new Map())
    expect(out.byDetachment).toHaveLength(6)
  })

  it('empty input → empty rollups', () => {
    const out = subReasonConcentration([], detToClient)
    expect(out.byDetachment).toEqual([])
    expect(out.byClient).toEqual([])
  })
})
