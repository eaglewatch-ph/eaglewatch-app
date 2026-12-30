import { describe, it, expect } from 'vitest'
import { validateAnswers, validateAnswer, answersToRows, assignmentProgress } from './filing'
import type { QuestionDraft } from './form'
import type { InspectionAssignment, InspectionQuadrantPost, PoolPost, SubmissionLite } from './types'

const q = (over: Partial<QuestionDraft>): QuestionDraft => ({
  question_key: 'k1', section_label: 'S', label: 'Q', type: 'checklist_cina',
  options: [], required: true, flag_rule: null, ...over,
})

describe('validateAnswer (per-field)', () => {
  it('required + empty → message', () => {
    expect(validateAnswer(q({ required: true }), '')).toMatch(/required/i)
  })
  it('optional + empty → null', () => {
    expect(validateAnswer(q({ required: false }), '')).toBeNull()
  })
  it('number with non-number → message', () => {
    expect(validateAnswer(q({ type: 'number' }), 'abc')).toMatch(/number/i)
  })
  it('valid choice → null', () => {
    expect(validateAnswer(q({ type: 'yes_no' }), 'yes')).toBeNull()
  })
  it('bad time → message', () => {
    expect(validateAnswer(q({ type: 'time' }), '99:99')).toMatch(/time/i)
  })
})

describe('validateAnswers', () => {
  it('flags missing required answers by label', () => {
    const errors = validateAnswers([q({ label: 'Firearm' })], {})
    expect(errors).toEqual(['Firearm: This answer is required.'])
  })
  it('accepts a complete valid set and skips optional blanks', () => {
    const qs = [
      q({ question_key: 'a', type: 'checklist_cina' }),
      q({ question_key: 'b', type: 'yes_no' }),
      q({ question_key: 'c', type: 'number' }),
      q({ question_key: 'd', type: 'time' }),
      q({ question_key: 'e', type: 'choice', options: ['AM', 'PM'] }),
      q({ question_key: 'f', type: 'photo' }),
      q({ question_key: 'g', type: 'short_text', required: false }),
    ]
    const errors = validateAnswers(qs, {
      a: 'complete', b: 'yes', c: '15', d: '14:30', e: 'AM', f: 'https://x/y.jpg',
    })
    expect(errors).toEqual([])
  })
  it('rejects out-of-vocabulary and malformed values', () => {
    expect(validateAnswers([q({ type: 'checklist_cina' })], { k1: 'sideways' })).toHaveLength(1)
    expect(validateAnswers([q({ type: 'yes_no' })], { k1: 'maybe' })).toHaveLength(1)
    expect(validateAnswers([q({ type: 'number' })], { k1: 'abc' })).toHaveLength(1)
    expect(validateAnswers([q({ type: 'time' })], { k1: '25:99' })).toHaveLength(1)
    expect(validateAnswers([q({ type: 'choice', options: ['AM', 'PM'] })], { k1: 'XX' })).toHaveLength(1)
  })
})

describe('answersToRows', () => {
  const idByKey = { k1: 'q-id-1', k2: 'q-id-2' }
  it('maps each answered question to its typed column and evaluates flags', () => {
    const qs = [
      q({ question_key: 'k1', type: 'checklist_cina', flag_rule: { when: 'equals', value: 'incomplete', severity: 'serious' } }),
      q({ question_key: 'k2', type: 'number', flag_rule: { when: 'gt', value: 15, severity: 'warning' } }),
    ]
    const rows = answersToRows(qs, { k1: 'incomplete', k2: '20' }, idByKey)
    expect(rows).toEqual([
      {
        question_id: 'q-id-1', question_key: 'k1',
        value_text: null, value_number: null, value_time: null, value_choice: 'incomplete', photo_url: null,
        flagged: true, flag_severity: 'serious',
      },
      {
        question_id: 'q-id-2', question_key: 'k2',
        value_text: null, value_number: 20, value_time: null, value_choice: null, photo_url: null,
        flagged: true, flag_severity: 'warning',
      },
    ])
  })
  it('skips unanswered questions entirely (one row per ANSWERED question)', () => {
    expect(answersToRows([q({ question_key: 'k1', required: false })], {}, idByKey)).toEqual([])
  })
  it('routes text/time/photo to their columns without flags', () => {
    const rows = answersToRows(
      [q({ question_key: 'k1', type: 'photo' }), q({ question_key: 'k2', type: 'time' })],
      { k1: 'https://x/p.jpg', k2: '06:15' }, idByKey,
    )
    expect(rows[0].photo_url).toBe('https://x/p.jpg')
    expect(rows[1].value_time).toBe('06:15')
    expect(rows.every((r) => !r.flagged)).toBe(true)
  })
})

describe('assignmentProgress', () => {
  const posts: PoolPost[] = [
    { id: 'p1', post_code: 'T1-1', post_name: 'Tower 1 Lobby', shift_filter: 'BOTH', command_role: null, post_type: 'permanent', is_active: true, display_order: 10 },
    { id: 'p2', post_code: 'T1-2', post_name: 'Tower 1 Roofdeck', shift_filter: 'BOTH', command_role: null, post_type: 'permanent', is_active: true, display_order: 20 },
  ]
  const membership: InspectionQuadrantPost[] = [
    { quadrant_id: 'qd1', post_id: 'p1' }, { quadrant_id: 'qd1', post_id: 'p2' },
  ]
  const assignment: InspectionAssignment = {
    id: 'a1', detachment_id: 'd1', supervisory_post_id: 'sp1', shift: 'DS',
    covers_all: true, quadrant_ids: [], rounds_per_shift: 2, required_checks_per_shift: 4,
    is_active: true, updated_at: '',
  }
  const sub = (over: Partial<SubmissionLite>): SubmissionLite => ({
    id: 's1', post_id: 'p1', shift: 'DS', round_no: 1, filed_at: '', ...over,
  })

  it('counts filed checks on covered posts for the assignment shift and builds round dots', () => {
    const subs = [sub({}), sub({ id: 's2', round_no: 2 }), sub({ id: 's3', post_id: 'p2', round_no: null })]
    const result = assignmentProgress(assignment, posts, membership, subs)
    expect(result.filed).toBe(3)
    expect(result.required).toBe(4)
    expect(result.perPost).toEqual([
      { postId: 'p1', postCode: 'T1-1', postName: 'Tower 1 Lobby', dots: [true, true], extra: 0 },
      { postId: 'p2', postCode: 'T1-2', postName: 'Tower 1 Roofdeck', dots: [false, false], extra: 1 },
    ])
  })
  it('ignores submissions on the other shift or uncovered posts', () => {
    const subs = [sub({ shift: 'NS' }), sub({ id: 's2', post_id: 'px' })]
    expect(assignmentProgress(assignment, posts, membership, subs).filed).toBe(0)
  })
})

// Failure caught: a filing whose photo was just uploaded (the value is the app link) is refused as "has not finished".
describe('photo answers', () => {
  it('accepts the app link and a public link, and refuses a local preview', () => {
    const q = { type: 'photo', required: true } as Parameters<typeof validateAnswer>[0]
    expect(validateAnswer(q, '/media/photos/post-inspections/u/a.jpg')).toBeNull()
    expect(validateAnswer(q, 'https://x/p.jpg')).toBeNull()
    expect(validateAnswer(q, 'blob:https://x/1')).toBe('Photo upload has not finished.')
  })

  // Failure caught: a video is saved as the answer to a required photo, and the reviewer's <img> shows nothing.
  it('refuses a video link in both spellings', () => {
    const q = { type: 'photo', required: true } as Parameters<typeof validateAnswer>[0]
    const key = 'incidents/video/11111111-1111-4111-8111-111111111111/1.mp4'
    expect(validateAnswer(q, `/media/videos/${key}`)).toBe('Photo upload has not finished.')
    expect(validateAnswer(q, `https://demo.supabase.co/storage/v1/object/public/videos/${key}`)).toBe('Photo upload has not finished.')
  })
})
