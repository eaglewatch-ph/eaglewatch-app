import { describe, it, expect } from 'vitest'
import { resolveSubmissionScope, SUBMISSION_FILTER_MAX_DETACHMENTS, saGroupOptions } from './submission-filters'
import type { SaGroupMap } from '@/lib/doc201/sa-grouping'

const D1 = '11111111-1111-4111-8111-111111111111'
const D2 = '22222222-2222-4222-8222-222222222222'
const groups: SaGroupMap = {
  [D1]: { key: 'sa:c1:a', label: 'Chain · SA A' },
  [D2]: { key: 'sa:c1:a', label: 'Chain · SA A' },
  '33333333-3333-4333-8333-333333333333': { key: 'sa:c1:b', label: 'Chain · SA B' },
}

// Failure caught: the screen and CSV filtering a different guard set, or a bad URL param silently filtering everything out.
describe('resolveSubmissionScope', () => {
  it('detachment wins over SA group', () => {
    expect(resolveSubmissionScope({ detachment: D1, saGroup: 'sa:c1:b', groups }))
      .toEqual({ detachmentIds: [D1], label: null, overCap: false })
  })

  it('an SA group key resolves to every store of that group', () => {
    const s = resolveSubmissionScope({ detachment: null, saGroup: 'sa:c1:a', groups })
    expect(s.detachmentIds?.sort()).toEqual([D1, D2])
    expect(s.label).toBe('Chain · SA A')
  })

  it('unknown SA group key → no filter, no label', () => {
    expect(resolveSubmissionScope({ detachment: null, saGroup: 'sa:gone', groups }))
      .toEqual({ detachmentIds: null, label: null, overCap: false })
  })

  it('a group of 91 stores → overCap and no ids (never a silently wrong filter)', () => {
    const big: SaGroupMap = Object.fromEntries(
      Array.from({ length: SUBMISSION_FILTER_MAX_DETACHMENTS + 1 }, (_, i) => [`id-${i}`, { key: 'sa:big', label: 'Big' }]),
    )
    expect(resolveSubmissionScope({ detachment: null, saGroup: 'sa:big', groups: big }))
      .toEqual({ detachmentIds: null, label: 'Big', overCap: true })
  })

  it('non-uuid detachment → ignored', () => {
    expect(resolveSubmissionScope({ detachment: 'not-a-uuid', saGroup: null, groups }))
      .toEqual({ detachmentIds: null, label: null, overCap: false })
  })

  it('saGroupOptions lists each group once, sorted by label', () => {
    expect(saGroupOptions(groups)).toEqual([
      { key: 'sa:c1:a', label: 'Chain · SA A' }, { key: 'sa:c1:b', label: 'Chain · SA B' },
    ])
  })
})
