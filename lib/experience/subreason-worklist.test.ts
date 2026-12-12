import { describe, expect, it } from 'vitest'
import { buildSubReasonWorklist, type SubReasonWorklistEpisode } from './subreason-worklist'

const ep = (over: Partial<SubReasonWorklistEpisode>): SubReasonWorklistEpisode => ({
  id: 'e1', employee_id: 'g1', end_date: '2026-08-01', exit_reason: 'resigned',
  detachment_id: null, exit_movement_id: null, ...over,
})

const name = () => 'Guard'
const code = () => null
const det = () => 'Site'

describe('buildSubReasonWorklist', () => {
  it('splits by movement linkage and sorts each side freshest-exit-first', () => {
    const out = buildSubReasonWorklist(
      [
        ep({ id: 'a', end_date: '2026-06-01', exit_movement_id: 'm1' }),
        ep({ id: 'b', end_date: '2026-08-10', exit_movement_id: 'm2' }),
        ep({ id: 'c', end_date: '2026-07-15', exit_movement_id: null }),
        ep({ id: 'd', end_date: '2026-05-01', exit_movement_id: null }),
      ],
      '2026-08-13', name, code, det,
    )
    expect(out.recordable.map(r => r.episodeId)).toEqual(['b', 'a'])
    expect(out.unlinked.map(r => r.episodeId)).toEqual(['c', 'd'])
    expect(out.recordable[0].movementId).toBe('m2')
    expect(out.recordable[0].daysSinceExit).toBe(3)
  })

  it('same-day exits tie-break on episode id (deterministic pagination-safe order)', () => {
    const out = buildSubReasonWorklist(
      [
        ep({ id: 'z', end_date: '2026-08-01', exit_movement_id: 'm1' }),
        ep({ id: 'a', end_date: '2026-08-01', exit_movement_id: 'm2' }),
      ],
      '2026-08-13', name, code, det,
    )
    expect(out.recordable.map(r => r.episodeId)).toEqual(['a', 'z'])
  })

  it('skips malformed rows (null date/reason) instead of emitting NaN/blank rows', () => {
    const out = buildSubReasonWorklist(
      [ep({ id: 'a', end_date: null }), ep({ id: 'b', exit_reason: null })],
      '2026-08-13', name, code, det,
    )
    expect(out.recordable).toEqual([])
    expect(out.unlinked).toEqual([])
  })

  it('future-dated exit clamps daysSinceExit to 0, not negative', () => {
    const out = buildSubReasonWorklist(
      [ep({ id: 'a', end_date: '2026-09-01', exit_movement_id: 'm1' })],
      '2026-08-13', name, code, det,
    )
    expect(out.recordable[0].daysSinceExit).toBe(0)
  })
})
