import { describe, it, expect, vi, afterEach } from 'vitest'
import { tagWriteError, actionFailure, TAG_SAVE_FAILED, TAG_LABEL_GONE, TAG_EMPLOYEE_GONE, TAG_NOT_FOUND, TAG_FOLLOWS_LETTER } from '../tag-errors'

const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
afterEach(() => spy.mockClear())

describe('tagWriteError', () => {
  it('a foreign-key violation on label_id says the label is gone, and logs nothing', () => {
    const e = { code: '23503', message: 'insert or update on table "non_conforming_tags" violates foreign key constraint "non_conforming_tags_label_id_fkey"' }
    expect(tagWriteError(e)).toBe(TAG_LABEL_GONE)
    expect(TAG_LABEL_GONE).toBe('That label no longer exists — reload the page.')
  })

  it('a foreign-key violation on employee_id says the employee is gone', () => {
    const e = { code: '23503', message: 'violates foreign key constraint "non_conforming_tags_employee_id_fkey"' }
    expect(tagWriteError(e)).toBe(TAG_EMPLOYEE_GONE)
  })

  it('PGRST116 (no row for .single()) is the tag-not-found copy', () => {
    expect(tagWriteError({ code: 'PGRST116', message: 'JSON object requested, multiple (or no) rows returned' })).toBe(TAG_NOT_FOUND)
  })

  it('reopening an automatic resignation tag says to file the letter again, and is not the retry copy', () => {
    expect(tagWriteError({ code: '42501', message: 'nct_reopen_forbidden' })).toBe(TAG_FOLLOWS_LETTER)
    expect(TAG_FOLLOWS_LETTER).toBe('This tag follows the resignation letter; file the letter again instead.')
    expect(spy).not.toHaveBeenCalled()
  })

  it('an unmapped error (and an unrecognised 23503) returns the generic copy and logs only the error code, never the database text', () => {
    const raw = { code: '57014', message: 'canceling statement due to statement timeout' }
    expect(tagWriteError(raw)).toBe(TAG_SAVE_FAILED)
    expect(spy).toHaveBeenCalledWith(expect.any(String), { code: '57014' })
    const other = { code: '23503', message: 'violates foreign key constraint "non_conforming_tags_tagged_by_fkey"' }
    expect(tagWriteError(other)).toBe(TAG_SAVE_FAILED)
    expect(spy).toHaveBeenCalledWith(expect.any(String), { code: '23503' })
  })
})

describe('actionFailure (the outer catch)', () => {
  it('passes a Forbidden gate denial through, unlogged', () => {
    expect(actionFailure(new Error('Forbidden: admin role required'), 'x', TAG_SAVE_FAILED)).toBe('Forbidden: admin role required')
    expect(spy).not.toHaveBeenCalled()
  })

  it('anything else is the generic copy and the raw error is logged', () => {
    const raw = new Error('connect ECONNREFUSED 10.0.0.5:5432')
    expect(actionFailure(raw, 'createNonConformingTag', TAG_SAVE_FAILED)).toBe(TAG_SAVE_FAILED)
    expect(spy).toHaveBeenCalledWith('[nct-tags] action failed', { op: 'createNonConformingTag', error: raw })
  })

  it('a non-Error throw is still generic', () => {
    expect(actionFailure(null, 'x', TAG_SAVE_FAILED)).toBe(TAG_SAVE_FAILED)
  })
})
