import { describe, it, expect } from 'vitest'
import { sanitizeWorkbenchPrefs, type StoredWorkbenchPrefs } from './workbench-prefs'

const FULL: StoredWorkbenchPrefs = {
  tab: 'rbtd', q: 'garcia', status: 'stalled', source: 'biometric', det: 'd1', sup: 'u1', sort: 'stalled:desc',
}

describe('sanitizeWorkbenchPrefs', () => {
  it('passes a fully-valid object through unchanged', () => {
    expect(sanitizeWorkbenchPrefs(FULL)).toEqual(FULL)
  })

  it('defaults missing fields to empty strings and tab to deviation', () => {
    expect(sanitizeWorkbenchPrefs({})).toEqual({
      tab: 'deviation', q: '', status: '', source: '', det: '', sup: '', sort: '',
    })
  })

  it('coerces an invalid tab to deviation', () => {
    expect(sanitizeWorkbenchPrefs({ tab: 'nonsense' })?.tab).toBe('deviation')
    expect(sanitizeWorkbenchPrefs({ tab: 'rbtd' })?.tab).toBe('rbtd')
  })

  it('ignores non-string field values (drops them to empty)', () => {
    const out = sanitizeWorkbenchPrefs({ q: 123, det: { x: 1 }, sort: ['a'] })
    expect(out).toEqual({ tab: 'deviation', q: '', status: '', source: '', det: '', sup: '', sort: '' })
  })

  it('returns null for non-object input (corrupt storage)', () => {
    expect(sanitizeWorkbenchPrefs(null)).toBeNull()
    expect(sanitizeWorkbenchPrefs('string')).toBeNull()
    expect(sanitizeWorkbenchPrefs(42)).toBeNull()
    expect(sanitizeWorkbenchPrefs(['array'])).toBeNull()
  })
})
