// lib/experience/revert-plan.test.ts
import { describe, it, expect } from 'vitest'
import { groupMilestoneReverts, planMilestoneRevert, type RevertSubject } from './revert-plan'

const subject = (p: Partial<RevertSubject> & { id: string }): RevertSubject => ({
  status: 'prepared', prepared_at: null, ...p,
})

describe('planMilestoneRevert', () => {
  it('steps awarded back to prepared', () => {
    expect(planMilestoneRevert(subject({ id: 'a', status: 'awarded', prepared_at: '2026-07-01' })))
      .toMatchObject({ kind: 'update', to: 'prepared', from: 'awarded' })
  })

  it('steps a prepared-then-skipped row back to prepared', () => {
    expect(planMilestoneRevert(subject({ id: 'b', status: 'skipped', prepared_at: '2026-07-01' })))
      .toMatchObject({ kind: 'update', to: 'prepared', from: 'skipped' })
  })

  it('DELETES a row skipped straight from pending — it has no prepared state to return to', () => {
    expect(planMilestoneRevert(subject({ id: 'c', status: 'skipped', prepared_at: null })))
      .toMatchObject({ kind: 'delete', to: 'pending' })
  })

  it('deletes a prepared row (pending is the absence of a row)', () => {
    expect(planMilestoneRevert(subject({ id: 'd', status: 'prepared' })))
      .toMatchObject({ kind: 'delete', to: 'pending' })
  })

  it('returns null for a status with nowhere to step back to', () => {
    expect(planMilestoneRevert(subject({ id: 'e', status: 'pending' }))).toBeNull()
  })
})

describe('groupMilestoneReverts', () => {
  it('buckets a mixed batch into the minimum set of operations', () => {
    const g = groupMilestoneReverts([
      subject({ id: 'a1', status: 'awarded', prepared_at: '2026-07-01' }),
      subject({ id: 'a2', status: 'awarded', prepared_at: '2026-07-02' }),
      subject({ id: 's1', status: 'skipped', prepared_at: '2026-07-01' }),
      subject({ id: 's2', status: 'skipped', prepared_at: null }),
      subject({ id: 'p1', status: 'prepared' }),
      subject({ id: 'x1', status: 'pending' }),
    ])
    expect(g.toPrepared.awarded).toEqual(['a1', 'a2'])
    expect(g.toPrepared.skipped).toEqual(['s1'])
    expect(g.toPending.sort()).toEqual(['p1', 's2'])
    expect(g.unrevertable).toEqual(['x1'])
  })

  it('never loses a row — every input lands in exactly one bucket', () => {
    const subjects: RevertSubject[] = [
      subject({ id: '1', status: 'awarded', prepared_at: 'x' }),
      subject({ id: '2', status: 'skipped', prepared_at: 'x' }),
      subject({ id: '3', status: 'skipped' }),
      subject({ id: '4', status: 'prepared' }),
      subject({ id: '5', status: 'pending' }),
    ]
    const g = groupMilestoneReverts(subjects)
    const seen = [
      ...g.toPrepared.awarded, ...g.toPrepared.skipped, ...g.toPending, ...g.unrevertable,
    ]
    expect(seen.sort()).toEqual(subjects.map(s => s.id).sort())
  })

  it('is empty-safe', () => {
    const g = groupMilestoneReverts([])
    expect(g.toPrepared.awarded).toEqual([])
    expect(g.toPending).toEqual([])
    expect(g.unrevertable).toEqual([])
  })
})
