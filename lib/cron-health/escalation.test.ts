import { describe, it, expect } from 'vitest'
import { planEscalations, buildEscalationMessage, type EscalationRow } from './escalation'

const NOW = Date.parse('2026-07-03T12:00:00Z')
const H = 3600_000

function row(over: Partial<EscalationRow>): EscalationRow {
  return { id: 'r1', created_at: new Date(NOW - 8 * H).toISOString(), payload: { job: 'ddo-automation' }, ...over }
}

describe('planEscalations', () => {
  it('escalates one stale unread row', () => {
    const plans = planEscalations([row({})], NOW, 6)
    expect(plans).toHaveLength(1)
    expect(plans[0]).toMatchObject({ job: 'ddo-automation', rowIds: ['r1'] })
    expect(plans[0].ageHours).toBe(8)
  })
  it('skips rows younger than the window (defense-in-depth vs the SQL cutoff)', () => {
    expect(planEscalations([row({ created_at: new Date(NOW - 2 * H).toISOString() })], NOW, 6)).toHaveLength(0)
  })
  it('skips recovered / daily-reminder / test / already-escalated / job-less rows', () => {
    // a reminder row that escalated would send one more [CRITICAL] notice every day
    expect(planEscalations([row({ payload: { job: 'x', reminder: true } })], NOW, 6)).toHaveLength(0)
    expect(planEscalations([row({ payload: { job: 'x', recovered: true } })], NOW, 6)).toHaveLength(0)
    expect(planEscalations([row({ payload: { job: 'x', test: true } })], NOW, 6)).toHaveLength(0)
    expect(planEscalations([row({ payload: { job: 'x', escalated_at: '2026-07-03T09:00:00Z' } })], NOW, 6)).toHaveLength(0)
    expect(planEscalations([row({ payload: {} })], NOW, 6)).toHaveLength(0)
  })
  it('groups multiple rows of one job into ONE plan carrying all row ids, oldest first', () => {
    const older = row({ id: 'a', created_at: new Date(NOW - 20 * H).toISOString() })
    const newer = row({ id: 'b', created_at: new Date(NOW - 9 * H).toISOString() })
    const plans = planEscalations([newer, older], NOW, 6)
    expect(plans).toHaveLength(1)
    expect(plans[0].rowIds).toEqual(['a', 'b'])
    expect(plans[0].oldestCreatedAt).toBe(older.created_at)
    expect(plans[0].ageHours).toBe(20)
  })
  it('separate jobs get separate plans', () => {
    const plans = planEscalations([row({ id: 'a' }), row({ id: 'b', payload: { job: 'other-job' } })], NOW, 6)
    expect(plans.map((p) => p.job).sort()).toEqual(['ddo-automation', 'other-job'])
  })
})

describe('buildEscalationMessage', () => {
  it('names the job and when the alert fired (Manila time), not how long ago', () => {
    const m = buildEscalationMessage({ label: 'DDO automation', firedAt: '2026-10-04T12:05:00Z', escalationHours: 6 })
    expect(m.title).toContain('DDO automation')
    expect(m.title.toLowerCase()).toContain('unacknowledged')
    expect(m.title).toContain('Oct 4, 2026, 8:05 PM')
    expect(m.body).toContain('Oct 4, 2026, 8:05 PM')
    expect(m.body).toContain('6')
  })
})
