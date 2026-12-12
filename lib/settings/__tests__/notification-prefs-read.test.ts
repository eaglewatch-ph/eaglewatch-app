// lib/settings/__tests__/notification-prefs-read.test.ts
import { describe, expect, it } from 'vitest'
import { notificationPrefsReadFailed } from '../notification-prefs-read'

describe('notificationPrefsReadFailed (#1876)', () => {
  it('a returned error is a failed read', () => {
    expect(notificationPrefsReadFailed({ data: null, error: { message: 'x' } })).toBe(true)
  })
  it('a network failure (status 0) is a failed read even without an error object', () => {
    expect(notificationPrefsReadFailed({ data: null, error: null, status: 0 })).toBe(true)
  })
  it('a missing row ({ data: null }) is a legitimate answer, not a failure', () => {
    expect(notificationPrefsReadFailed({ data: null, error: null, status: 200 })).toBe(false)
    expect(notificationPrefsReadFailed({ data: null, error: null })).toBe(false)
  })
  it('a row is not a failure', () => {
    expect(notificationPrefsReadFailed({ data: { prefs: {} }, error: null, status: 200 })).toBe(false)
  })
})
