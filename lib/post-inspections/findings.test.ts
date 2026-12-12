import { describe, it, expect } from 'vitest'
import {
  deriveAnswerFindings, deriveDistanceFinding, deriveBackfillFinding,
  DISTANCE_THRESHOLD_M, BACKFILL_MIN_COUNT, BACKFILL_WINDOW_MIN, BACKFILL_NEAR_END_MIN,
  type FindingSubmission, type FindingAnswer,
} from './findings'
import type { QuestionDraft } from './form'

const q = (over: Partial<QuestionDraft>): QuestionDraft => ({
  question_key: 'k1', section_label: 'Equipment', label: 'Firearm', type: 'checklist_cina',
  options: [], required: true, flag_rule: null, ...over,
})
const sub = (over: Partial<FindingSubmission> = {}): FindingSubmission => ({
  id: 'sub-1', detachment_id: 'det-1', submitted_by: 'user-1', shift: 'DS',
  filed_at: '2026-07-07T09:00:00Z', distance_m: null, ...over,
})

describe('deriveAnswerFindings', () => {
  it('emits one finding per flagged answer, kind by question type', () => {
    const questions = [
      q({ question_key: 'k1', type: 'checklist_cina', label: 'Firearm' }),
      q({ question_key: 'k2', type: 'yes_no', label: 'Visitors logged?' }),
      q({ question_key: 'k3', type: 'checklist_cina', label: 'Radio' }),
    ]
    const answers: FindingAnswer[] = [
      { question_id: 'qid1', question_key: 'k1', flagged: true, flag_severity: 'serious', value_choice: 'incomplete', value_text: null, value_number: null, value_time: null },
      { question_id: 'qid2', question_key: 'k2', flagged: true, flag_severity: 'warning', value_choice: 'no', value_text: null, value_number: null, value_time: null },
      { question_id: 'qid3', question_key: 'k3', flagged: false, flag_severity: null, value_choice: 'complete', value_text: null, value_number: null, value_time: null },
    ]
    const out = deriveAnswerFindings(sub(), answers, questions)
    expect(out).toHaveLength(2)
    expect(out[0]).toMatchObject({ dedupeKey: 'flag:sub-1:qid1', kind: 'equipment', severity: 'serious', submissionId: 'sub-1' })
    expect(out[0].title).toContain('Firearm')
    expect(out[1]).toMatchObject({ dedupeKey: 'flag:sub-1:qid2', kind: 'custom', severity: 'warning' })
  })

  it('skips answers whose question is missing from the set', () => {
    const answers: FindingAnswer[] = [
      { question_id: 'qidX', question_key: 'gone', flagged: true, flag_severity: 'serious', value_choice: 'incomplete', value_text: null, value_number: null, value_time: null },
    ]
    expect(deriveAnswerFindings(sub(), answers, [q({ question_key: 'k1' })])).toEqual([])
  })
})

describe('deriveDistanceFinding', () => {
  it('flags when distance exceeds threshold', () => {
    const f = deriveDistanceFinding(sub({ distance_m: DISTANCE_THRESHOLD_M + 1 }))
    expect(f).toMatchObject({ dedupeKey: 'distance:sub-1', kind: 'distance', severity: 'warning', submissionId: 'sub-1' })
    expect(f!.title).toContain('m from site')
  })
  it('returns null at/under threshold or when distance is null', () => {
    expect(deriveDistanceFinding(sub({ distance_m: DISTANCE_THRESHOLD_M }))).toBeNull()
    expect(deriveDistanceFinding(sub({ distance_m: null }))).toBeNull()
  })
  it('honors a custom per-detachment distance threshold', () => {
    const t = { distanceThresholdM: 50, backfillMinCount: 5, backfillWindowMin: 20, backfillNearEndMin: 45 }
    // 100 m passes the default 200 m but trips a custom 50 m limit.
    expect(deriveDistanceFinding(sub({ distance_m: 100 }))).toBeNull()
    const f = deriveDistanceFinding(sub({ distance_m: 100 }), t)
    expect(f).toMatchObject({ kind: 'distance', details: { threshold_m: 50 } })
    expect(f!.title).toContain('over 50 m')
  })
})

describe('deriveBackfillFinding', () => {
  // shiftEndMinute = 18:00 = 1080 (DS). BACKFILL_NEAR_END_MIN=45 -> burst must
  // end at/after 1035 (17:15). BACKFILL_WINDOW_MIN=20, BACKFILL_MIN_COUNT=5.
  // PHT->UTC: subtract 8h; when the PHT hour is before 08:00 the UTC instant
  // rolls back to the previous calendar day (e.g. 06:30 PHT 07-07 = 22:30 UTC 07-06).
  const t = (hh: number, mm: number) => {
    const utcHh = ((hh - 8) + 24) % 24
    const day = hh < 8 ? '06' : '07'
    return `2026-07-${day}T${String(utcHh).padStart(2, '0')}:${String(mm).padStart(2, '0')}:00Z`
  }

  it('flags 5 checks within 20 min ending near shift end', () => {
    const times = [ t(17, 30), t(17, 33), t(17, 36), t(17, 40), t(17, 45) ]
    const subs = times.map((filed_at, i) => sub({ id: `s${i}`, filed_at }))
    const f = deriveBackfillFinding(subs, 1080)
    expect(f).toMatchObject({ kind: 'pattern', severity: 'warning', dedupeKey: 'backfill:det-1:user-1:DS:2026-07-07' })
    expect(f!.submissionId).toBe('s4') // anchored to the last in the burst
    expect(f!.details).toMatchObject({ count: 5 })
  })

  it('does not flag a steady spread across the shift', () => {
    const subs = [ t(6, 30), t(9, 0), t(12, 0), t(15, 0), t(17, 45) ].map((filed_at, i) => sub({ id: `s${i}`, filed_at }))
    expect(deriveBackfillFinding(subs, 1080)).toBeNull()
  })

  it('does not flag a burst that is not near shift end', () => {
    const subs = [ t(9, 0), t(9, 3), t(9, 6), t(9, 9), t(9, 12) ].map((filed_at, i) => sub({ id: `s${i}`, filed_at }))
    expect(deriveBackfillFinding(subs, 1080)).toBeNull()
  })

  it('needs at least BACKFILL_MIN_COUNT', () => {
    const subs = [ t(17, 30), t(17, 33), t(17, 36), t(17, 45) ].map((filed_at, i) => sub({ id: `s${i}`, filed_at }))
    expect(deriveBackfillFinding(subs, 1080)).toBeNull()
  })

  it('flags an NS burst near the 06:00 shift end (effective day rolls back)', () => {
    // NS shift end 06:00 → normalized (6*60 + 1440 - 720) % 1440 = 1080. A burst
    // 05:30–05:45 PHT on 07-07 belongs to NS operational day 07-06.
    const subs = [ t(5, 30), t(5, 33), t(5, 36), t(5, 39), t(5, 45) ]
      .map((filed_at, i) => sub({ id: `n${i}`, shift: 'NS', filed_at }))
    const f = deriveBackfillFinding(subs, 1080)
    expect(f).toMatchObject({ kind: 'pattern', dedupeKey: 'backfill:det-1:user-1:NS:2026-07-06' })
    expect(f!.submissionId).toBe('n4')
  })

  it('honors a custom per-detachment backfill min count', () => {
    // 3 checks within 20 min near shift end: passes a custom minCount=3, not the default 5.
    const subs = [ t(17, 35), t(17, 40), t(17, 45) ].map((filed_at, i) => sub({ id: `c${i}`, filed_at }))
    expect(deriveBackfillFinding(subs, 1080)).toBeNull()
    const custom = { distanceThresholdM: 200, backfillMinCount: 3, backfillWindowMin: 20, backfillNearEndMin: 45 }
    const f = deriveBackfillFinding(subs, 1080, custom)
    expect(f).toMatchObject({ kind: 'pattern', details: { count: 3 } })
  })

  it('does not flag a steady NS spread across the shift', () => {
    // 19:00, 22:00, 01:00, 04:00, 05:45 PHT — spread over the whole NS shift.
    const subs = [ t(19, 0), t(22, 0), t(1, 0), t(4, 0), t(5, 45) ]
      .map((filed_at, i) => sub({ id: `n${i}`, shift: 'NS', filed_at }))
    expect(deriveBackfillFinding(subs, 1080)).toBeNull()
  })
})
