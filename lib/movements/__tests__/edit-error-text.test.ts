import { describe, expect, it } from 'vitest'
import {
  EDIT_ATTACHMENT_TEXT, EDIT_CHECK_GENERIC_TEXT, EDIT_NOT_FOUND_TEXT, EDIT_RETRY_TEXT, EDIT_TYPE_NOT_EDITABLE_TEXT, EDIT_TYPE_PAIR_TEXT, EDIT_VOID_ROW_TEXT, EDIT_FAILED_TEXT, EDIT_FK_DETACHMENT_TEXT, EDIT_FK_GENERIC_TEXT, EDIT_FORMAT_TEXT, EDIT_LOCKED_TEXT,
  EDIT_NOT_NULL_GENERIC_TEXT, EDIT_ONE_OPEN_RBTD_TEXT, EDIT_UNCERTAIN_TEXT, REMARKS_FAILED_TEXT, REMARKS_UNCERTAIN_TEXT, movementEditErrorText,
} from '../edit-error-text'
import { RETIRED_REF_TEXT } from '@/lib/storage/retired-ref-error'

const SECRET = 'secret_leak_token'
const err = (code: string, message: string, details = '') => ({ code, message: `${message} ${SECRET}`, details: `${details} ${SECRET}` })

const CHECKS = [
  'guard_movement_reports_exit_sub_reason_check', 'guard_movement_reports_desirable_check', 'guard_movement_reports_may_reapply_check',
  'guard_movement_reports_movement_type_check', 'guard_movement_reports_rbtd_recommendation_check', 'guard_movement_reports_review_status_check',
]

describe('movementEditErrorText', () => {
  it('maps the retirement protocol errors to their fixed copy first', () => {
    expect(movementEditErrorText({ code: 'EW410', message: SECRET }, 400)).toEqual({ error: RETIRED_REF_TEXT })
  })

  it.each([
    ['a lost response (status 0, no code)', { code: '', message: SECRET }, 0],
    ['a gateway 5xx with no code', { code: '', message: SECRET }, 502],
    ['a connection-class code', { code: '08006', message: SECRET }, 503],
    ['a PostgREST infrastructure code', { code: 'PGRST002', message: SECRET }, 503],
  ])('%s is outcome-unknown copy flagged uncertain', (_n, e, status) => {
    expect(movementEditErrorText(e, status)).toEqual({ error: EDIT_UNCERTAIN_TEXT, uncertain: true })
    expect(movementEditErrorText(e, status, 'remarks')).toEqual({ error: REMARKS_UNCERTAIN_TEXT, uncertain: true })
  })

  it.each(CHECKS)('a CHECK refusal (%s) gets its own sentence, distinct from the generic one', (name) => {
    const r = movementEditErrorText(err('23514', `new row violates check constraint "${name}"`), 400)
    expect(r.uncertain).toBeUndefined()
    expect(r.error).not.toBe(EDIT_CHECK_GENERIC_TEXT)
    expect(r.error).toMatch(/nothing was changed\.$/)
    expect(r.error).not.toContain(name)
    expect(r.error).not.toContain(SECRET)
  })
  it('the six CHECK sentences are all different', () => {
    const texts = CHECKS.map((n) => movementEditErrorText(err('23514', `violates check constraint "${n}"`), 400).error)
    expect(new Set(texts).size).toBe(CHECKS.length)
  })
  it('an unknown CHECK is the generic sentence', () => {
    expect(movementEditErrorText(err('23514', 'violates check constraint "guard_movement_reports_new_check"'), 400)).toEqual({ error: EDIT_CHECK_GENERIC_TEXT })
  })

  it('a NOT NULL refusal names the field in user words', () => {
    const det = movementEditErrorText(err('23502', 'null value in column "detachment_id" of relation "guard_movement_reports" violates not-null constraint'), 400)
    expect(det.error).toMatch(/detachment is required/i)
    const eff = movementEditErrorText(err('23502', 'null value in column "effective_date" violates not-null constraint'), 400)
    expect(eff.error).toMatch(/effective date is required/i)
    for (const r of [det, eff]) { expect(r.error).not.toContain('detachment_id'); expect(r.error).not.toContain(SECRET) }
  })
  it('a NOT NULL on another column (prior_detachment_id) or an unknown one is the generic sentence', () => {
    expect(movementEditErrorText(err('23502', 'null value in column "prior_detachment_id" violates not-null constraint'), 400)).toEqual({ error: EDIT_NOT_NULL_GENERIC_TEXT })
    expect(movementEditErrorText(err('23502', 'null value in column "guard_id" violates not-null constraint'), 400)).toEqual({ error: EDIT_NOT_NULL_GENERIC_TEXT })
  })

  it('a foreign-key refusal: detachment vs any other record', () => {
    expect(movementEditErrorText(err('23503', 'violates foreign key constraint "guard_movement_reports_detachment_id_fkey"'), 409).error).toBe(EDIT_FK_DETACHMENT_TEXT)
    expect(movementEditErrorText(err('23503', 'violates foreign key constraint "guard_movement_reports_edited_by_fkey"'), 409).error).toBe(EDIT_FK_GENERIC_TEXT)
  })

  it.each(['42501', 'P0001'])('a trigger / policy refusal (%s) is the locked sentence', (code) => {
    expect(movementEditErrorText(err(code, 'Recorded by the roster import'), 403)).toEqual({ error: EDIT_LOCKED_TEXT })
  })
  it('the attachment-ownership trigger has its own sentence', () => {
    expect(movementEditErrorText(err('42501', 'This attachment is not one you uploaded.'), 403)).toEqual({ error: EDIT_ATTACHMENT_TEXT })
  })

  // gm_edit_movement's refusals: without these the editor read the "check the fields" format sentence for a void row or an impossible type.
  it.each([
    ['void_row', EDIT_VOID_ROW_TEXT], ['type_pair', EDIT_TYPE_PAIR_TEXT], ['type_not_editable', EDIT_TYPE_NOT_EDITABLE_TEXT], ['forbidden_key: review_status', EDIT_LOCKED_TEXT],
  ])('a 22023 refusal "%s" gets its own sentence, not the format one', (message, text) => {
    const r = movementEditErrorText(err('22023', message), 400)
    expect(r).toEqual({ error: text })
    expect(r.error).not.toBe(EDIT_FORMAT_TEXT)
  })
  it('a vanished row (P0002) and a concurrent change (55000) have their own sentences, for the remarks cell too', () => {
    for (const subject of ['changes', 'remarks'] as const) {
      expect(movementEditErrorText(err('P0002', 'not_found'), 404, subject)).toEqual({ error: EDIT_NOT_FOUND_TEXT })
      expect(movementEditErrorText(err('55000', 'changed during the call, retry'), 409, subject)).toEqual({ error: EDIT_RETRY_TEXT })
    }
  })

  it('a data-exception code (class 22) is the format sentence', () => {
    expect(movementEditErrorText(err('22007', 'invalid input syntax for type date'), 400)).toEqual({ error: EDIT_FORMAT_TEXT })
  })

  it('anything else is the generic failed sentence (remarks: its own wording)', () => {
    expect(movementEditErrorText(err('XX000', 'boom'), 500)).toEqual({ error: EDIT_FAILED_TEXT })
    expect(movementEditErrorText(err('23514', 'violates check constraint "guard_movement_reports_desirable_check"'), 400, 'remarks')).toEqual({ error: REMARKS_FAILED_TEXT })
    expect(movementEditErrorText(err('XX000', 'boom'), 500, 'remarks')).toEqual({ error: REMARKS_FAILED_TEXT })
    expect(movementEditErrorText(err('42501', 'row-level security'), 403, 'remarks')).toEqual({ error: EDIT_LOCKED_TEXT })
  })

  it('no branch ever returns the input message, details or constraint text', () => {
    const inputs = [
      err('23514', 'violates check constraint "guard_movement_reports_desirable_check"', 'Failing row contains (secret)'),
      err('23502', 'null value in column "detachment_id"', 'Failing row contains (secret)'),
      err('23503', 'violates foreign key', 'Key (detachment_id)=(secret) is not present'),
      err('42501', 'denied'), err('22P02', 'invalid input'), err('XX000', 'boom'), { code: '', message: SECRET },
    ]
    for (const e of inputs) for (const status of [0, 400]) for (const subject of ['changes', 'remarks'] as const) {
      const out = JSON.stringify(movementEditErrorText(e, status, subject))
      expect(out).not.toContain(SECRET)
      expect(out).not.toMatch(/secret|_check|_fkey|detachment_id/)
    }
  })
})

describe('movementEditErrorText — one open back-to-duty request per guard', () => {
  // Catches the editor showing the generic failure when a row is retyped into a second open request: the person cannot tell why.
  it('a 23505 naming the index gets the specific sentence; another 23505 keeps the generic text', () => {
    const named = movementEditErrorText(err('23505', 'duplicate key value violates unique constraint "gmr_one_open_rbtd_per_guard"'), 409)
    expect(named).toEqual({ error: EDIT_ONE_OPEN_RBTD_TEXT })
    const other = movementEditErrorText(err('23505', 'duplicate key value violates unique constraint "some_other_idx"'), 409)
    expect(other.error).not.toBe(EDIT_ONE_OPEN_RBTD_TEXT)
    expect(other.error).not.toContain(SECRET)
  })
})
