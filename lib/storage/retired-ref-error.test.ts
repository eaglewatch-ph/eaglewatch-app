import { describe, expect, it } from 'vitest'
import { RETIRED_REF_RETRY_TEXT, RETIRED_REF_TEXT, isRetiredRefError, retiredRefMessage, retiredRefOutcome } from './retired-ref-error'

describe('retired-ref-error', () => {
  it('EW410 -> the fixed "take the photo again" text, permanent', () => {
    expect(retiredRefOutcome({ code: 'EW410', message: 'storage_ref_retired', details: 'photos/a/b.jpg' })).toEqual({ code: 'EW410', text: RETIRED_REF_TEXT, permanent: true })
    expect(RETIRED_REF_TEXT).toBe('This photo was removed before the report was saved. Please take the photo again.')
  })
  it('EW411 -> a generic retry text, not permanent', () => {
    expect(retiredRefOutcome({ code: 'EW411' })).toEqual({ code: 'EW411', text: RETIRED_REF_RETRY_TEXT, permanent: false })
  })
  it('recognises a message-only (re-thrown) error by the SQL constants', () => {
    expect(retiredRefMessage(new Error('storage_ref_retired'))).toBe(RETIRED_REF_TEXT)
    expect(retiredRefMessage(new Error('boom storage_ref_isolation boom'))).toBe(RETIRED_REF_RETRY_TEXT)
  })
  it('never echoes the exception text or the object path', () => {
    const text = retiredRefMessage({ code: 'EW410', message: 'storage_ref_retired', details: 'photos/guard-soundoffs/secret.jpg' }) as string
    expect(text).not.toContain('secret')
    expect(text).not.toContain('storage_ref')
  })
  it('ignores every other error', () => {
    for (const e of [null, undefined, 'EW410', 42, {}, { code: '23505' }, new Error('duplicate key'), { code: 'EW412' }]) {
      expect(retiredRefMessage(e)).toBeNull()
      expect(isRetiredRefError(e)).toBe(false)
    }
  })
})
