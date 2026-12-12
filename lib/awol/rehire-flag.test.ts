// lib/awol/rehire-flag.test.ts
import { describe, it, expect } from 'vitest'
import {
  classifyRehire, isRehireContext, REHIRE_CLEARANCE_LABEL,
  type EpisodeEvidenceRow, type CaseEvidenceRow, type MovementEvidenceRow, type ClearanceTagRow,
} from './rehire-flag'

const ep = (over: Partial<EpisodeEvidenceRow> = {}): EpisodeEvidenceRow => ({
  end_date: '2025-11-30', exit_reason: 'awol_permanent', detachment_name: 'Alpha Site', ...over,
})
const cs = (over: Partial<CaseEvidenceRow> = {}): CaseEvidenceRow => ({
  id: 'case-1', outcome: 'permanent', closed_at: '2026-01-15T04:00:00Z', detachment_name: 'Bravo Site', ...over,
})
const mv = (over: Partial<MovementEvidenceRow> = {}): MovementEvidenceRow => ({
  movement_type: 'awol_permanent', effective_date: '2026-01-15', detachment_name: 'Bravo Site', ...over,
})
const tag = (over: Partial<ClearanceTagRow> = {}): ClearanceTagRow => ({
  id: 'tag-1', resolved_at: null, blocks_assignment_orders: true, created_at: '2026-07-01T00:00:00Z', ...over,
})

describe('classifyRehire', () => {
  it('unflagged on no evidence', () => {
    const r = classifyRehire({ episodes: [], cases: [], movements: [], tags: [] })
    expect(r.flagged).toBe(false)
    expect(r.evidence).toEqual([])
    expect(r.clearanceTag).toBeNull()
  })

  it('flags on a permanent episode alone (legacy history)', () => {
    const r = classifyRehire({ episodes: [ep()], cases: [], movements: [], tags: [] })
    expect(r.flagged).toBe(true)
    expect(r.evidence).toHaveLength(1)
    expect(r.evidence[0]).toMatchObject({ source: 'episode', date: '2025-11-30', detachmentName: 'Alpha Site' })
  })

  it('ignores non-permanent episodes and non-permanent case outcomes', () => {
    const r = classifyRehire({
      episodes: [ep({ exit_reason: 'resigned' })],
      cases: [cs({ outcome: 'returned' }), cs({ id: 'c2', outcome: 'cleared' })],
      movements: [],
      tags: [],
    })
    expect(r.flagged).toBe(false)
  })

  it('ignores an OPEN permanent-outcome case (closed_at null)', () => {
    const r = classifyRehire({ episodes: [], cases: [cs({ closed_at: null })], movements: [], tags: [] })
    expect(r.flagged).toBe(false)
  })

  it('carries the IAS link onto case evidence', () => {
    const links = new Map([['case-1', { id: 'ias-9', blotterCaseNo: 'IAS-2026-0009' }]])
    const r = classifyRehire({ episodes: [], cases: [cs()], movements: [], tags: [], iasByCaseId: links })
    expect(r.evidence[0]).toMatchObject({
      source: 'awol_case', caseId: 'case-1',
      iasLink: { id: 'ias-9', blotterCaseNo: 'IAS-2026-0009' },
    })
  })

  it('dedups a movement mirroring a case on the same date (case wins)', () => {
    const r = classifyRehire({ episodes: [], cases: [cs()], movements: [mv()], tags: [] })
    expect(r.evidence).toHaveLength(1)
    expect(r.evidence[0].source).toBe('awol_case')
  })

  it('keeps a movement whose date matches no case', () => {
    const r = classifyRehire({ episodes: [], cases: [cs()], movements: [mv({ effective_date: '2024-03-01' })], tags: [] })
    expect(r.evidence.map(e => e.source).sort()).toEqual(['awol_case', 'movement'])
  })

  it('sorts evidence newest-first (null dates last)', () => {
    const r = classifyRehire({
      episodes: [ep({ end_date: '2024-05-01' }), ep({ end_date: null })],
      cases: [cs()], // 2026-01-15
      movements: [],
      tags: [],
    })
    expect(r.evidence.map(e => e.date)).toEqual(['2026-01-15', '2024-05-01', null])
  })

  it('prefers an unresolved clearance tag over a resolved one', () => {
    const r = classifyRehire({
      episodes: [ep()], cases: [], movements: [],
      tags: [
        tag({ id: 'old', resolved_at: '2026-06-01T00:00:00Z', created_at: '2026-05-01T00:00:00Z' }),
        tag({ id: 'live', resolved_at: null, created_at: '2026-06-15T00:00:00Z' }),
      ],
    })
    expect(r.clearanceTag).toMatchObject({ id: 'live', resolvedAt: null, blocking: true })
  })

  it('falls back to the most recent resolved tag', () => {
    const r = classifyRehire({
      episodes: [ep()], cases: [], movements: [],
      tags: [
        tag({ id: 'older', resolved_at: '2026-05-02T00:00:00Z', created_at: '2026-05-01T00:00:00Z', blocks_assignment_orders: false }),
        tag({ id: 'newer', resolved_at: '2026-06-02T00:00:00Z', created_at: '2026-06-01T00:00:00Z' }),
      ],
    })
    expect(r.clearanceTag?.id).toBe('newer')
  })

  it('reports a clearance tag even when evidence is empty (tag without history: not flagged)', () => {
    const r = classifyRehire({ episodes: [], cases: [], movements: [], tags: [tag()] })
    expect(r.flagged).toBe(false)
    expect(r.clearanceTag?.id).toBe('tag-1')
  })
})

describe('isRehireContext', () => {
  it('true for tier I / II / III statuses', () => {
    for (const s of ['new_guard', 'for_interview', 'for_ojt', 'on_duty', 'reserve', 'awol_confirmed']) {
      expect(isRehireContext(s)).toBe(true)
    }
  })
  it('false for the 5 terminal statuses and empty', () => {
    for (const s of ['dismissed', 'backout', 'resigned', 'awol_permanent', 'deceased']) {
      expect(isRehireContext(s)).toBe(false)
    }
    expect(isRehireContext(null)).toBe(false)
    expect(isRehireContext(undefined)).toBe(false)
  })
})

describe('REHIRE_CLEARANCE_LABEL', () => {
  it('matches the migration seed string exactly', () => {
    expect(REHIRE_CLEARANCE_LABEL).toBe('Rehire clearance — prior permanent AWOL')
  })
})
