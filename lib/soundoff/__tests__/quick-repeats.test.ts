import { describe, expect, it } from 'vitest'
import { planQuickRepeatDeletes } from '../quick-repeats'

const row = (id: string, t: string, extra: Partial<{ photo_url: string; latitude: number; longitude: number }> = {}) => ({
  id, submitted_at: `2026-06-22T07:22:${t}Z`, photo_url: null, latitude: null, longitude: null, ...extra,
})

describe('planQuickRepeatDeletes', () => {
  it('keeps the earliest of identical copies and deletes the rest', () => {
    expect(planQuickRepeatDeletes([{ source: 'guard', gap_seconds: 10, soundoffs: [row('a', '00'), row('b', '10')] }]))
      .toEqual([{ source: 'guard', deleteId: 'b', keptId: 'a' }])
  })

  it('keeps the copy with a photo, then GPS, even when it came later', () => {
    const plan = planQuickRepeatDeletes([
      { source: 'sa', gap_seconds: 30, soundoffs: [row('a', '00'), row('b', '10', { latitude: 1, longitude: 2 }), row('c', '30', { photo_url: 'p' })] },
    ])
    expect(plan.map((p) => [p.deleteId, p.keptId])).toEqual([['a', 'c'], ['b', 'c']])
  })

  it('leaves groups a minute or more apart for a person to review', () => {
    expect(planQuickRepeatDeletes([
      { source: 'guard', gap_seconds: 60, soundoffs: [row('a', '00'), row('b', '59')] },
      { source: 'guard', gap_seconds: 597, soundoffs: [row('c', '00'), row('d', '01')] },
    ])).toEqual([])
  })

  it('leaves any group with an admin-edited row for a person', () => {
    expect(planQuickRepeatDeletes([
      { source: 'sa', gap_seconds: 23, soundoffs: [{ ...row('a', '00'), edited: true }, row('b', '23')] },
    ])).toEqual([])
  })
})
