// lib/dashboard/anomalies/rules/__tests__/stale-leads.test.ts
import { describe, it, expect } from 'vitest'
import { selectStaleLeads, type StaleLeadInput } from '../stale-leads-pure'

const DAY = 86_400_000
const NOW = Date.parse('2026-06-20T00:00:00Z')

function lead(p: Partial<StaleLeadInput> & { id: string }): StaleLeadInput {
  return {
    funnel: 'inquiry', name: 'Acme', stageLabel: 'Contacted',
    createdAtMs: NOW - 30 * DAY, lastTouchMs: NOW - 30 * DAY,
    terminal: false, surveyDateStr: null, proposalSentAtMs: null,
    ...p,
  }
}

describe('selectStaleLeads', () => {
  it('flags non-terminal leads idle beyond the threshold', () => {
    const out = selectStaleLeads([lead({ id: 'a', lastTouchMs: NOW - 10 * DAY })], { nowMs: NOW, thresholdDays: 7 })
    expect(out.map((x) => x.id)).toEqual(['a'])
    expect(out[0].idleDays).toBe(10)
  })
  it('ignores leads within the threshold', () => {
    const out = selectStaleLeads([lead({ id: 'fresh', lastTouchMs: NOW - 3 * DAY })], { nowMs: NOW, thresholdDays: 7 })
    expect(out).toHaveLength(0)
  })
  it('ignores terminal leads', () => {
    const out = selectStaleLeads([lead({ id: 't', terminal: true, lastTouchMs: NOW - 40 * DAY })], { nowMs: NOW, thresholdDays: 7 })
    expect(out).toHaveLength(0)
  })
  it('excludes leads with a future scheduled survey', () => {
    const out = selectStaleLeads([lead({ id: 's', lastTouchMs: NOW - 40 * DAY, surveyDateStr: '2026-12-01' })], { nowMs: NOW, thresholdDays: 7 })
    expect(out).toHaveLength(0)
  })
  it('still flags a lead whose survey date is in the past', () => {
    const out = selectStaleLeads([lead({ id: 's2', lastTouchMs: NOW - 40 * DAY, surveyDateStr: '2026-01-01' })], { nowMs: NOW, thresholdDays: 7 })
    expect(out.map((x) => x.id)).toEqual(['s2'])
  })
  it('excludes leads with a recent proposal (within threshold)', () => {
    const out = selectStaleLeads([lead({ id: 'p', lastTouchMs: NOW - 40 * DAY, proposalSentAtMs: NOW - 2 * DAY })], { nowMs: NOW, thresholdDays: 7 })
    expect(out).toHaveLength(0)
  })
  it('sorts most-idle first', () => {
    const out = selectStaleLeads([
      lead({ id: 'a', lastTouchMs: NOW - 10 * DAY }),
      lead({ id: 'b', lastTouchMs: NOW - 30 * DAY }),
    ], { nowMs: NOW, thresholdDays: 7 })
    expect(out.map((x) => x.id)).toEqual(['b', 'a'])
  })
  it('uses the PHT day boundary for survey suppression (a survey now in the PHT past no longer suppresses)', () => {
    // 2026-06-20T20:00Z = 2026-06-21 04:00 PHT, so PHT "today" is 2026-06-21.
    const nowPhtBoundary = Date.parse('2026-06-20T20:00:00Z')
    const out = selectStaleLeads(
      [lead({ id: 'svc', lastTouchMs: nowPhtBoundary - 40 * DAY, surveyDateStr: '2026-06-20' })],
      { nowMs: nowPhtBoundary, thresholdDays: 7 },
    )
    expect(out.map((x) => x.id)).toEqual(['svc'])
  })
})
