import { describe, expect, it } from 'vitest'
import { groupByAudience } from '../groups'
import { guideAudience } from '../audience'
import { SECTIONS, getSections } from '../guard-guide'

describe('groupByAudience', () => {
  it('gives a guard viewer one group with no headings', () => {
    const groups = groupByAudience(getSections(guideAudience(['guard'])))
    expect(groups).toHaveLength(1)
    expect(groups[0].heading).toBeNull()
    expect(groups[0].caption).toBeNull()
    expect(groups[0].items.map((s) => s.id)).toEqual(getSections('guard').map((s) => s.id))
  })

  it('gives a supervisor viewer two labelled groups, guards first, each in array order', () => {
    const groups = groupByAudience(getSections(guideAudience(['supervisor', 'guard'])))
    expect(groups.map((g) => g.heading)).toEqual(['For guards', 'For supervisors & SAs'])
    expect(groups.map((g) => g.caption)).toEqual([
      'What every guard needs to know on duty.',
      'Screening, reports and scheduling.',
    ])
    expect(groups[0].items.map((s) => s.id)).toEqual(SECTIONS.filter((s) => s.audience === 'guard').map((s) => s.id))
    expect(groups[1].items.map((s) => s.id)).toEqual(SECTIONS.filter((s) => s.audience === 'supervisor').map((s) => s.id))
  })

  it('puts guard first even when the input lists a supervisor item first, and drops empty groups', () => {
    const items = [
      { id: 'b', audience: 'supervisor' as const },
      { id: 'a', audience: 'guard' as const },
    ]
    expect(groupByAudience(items).map((g) => g.audience)).toEqual(['guard', 'supervisor'])
    expect(groupByAudience([items[0]])).toEqual([{ audience: 'supervisor', heading: null, caption: null, items: [items[0]] }])
    expect(groupByAudience([])).toEqual([])
  })
})
