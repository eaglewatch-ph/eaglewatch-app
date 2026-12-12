import { describe, expect, it } from 'vitest'
import { NAV_GROUP_LABELS, sanitizeNavOpenGroups } from '../nav-open-groups'

describe('nav open groups', () => {
  it('group labels are unique — they are the saved keys', () => {
    expect(NAV_GROUP_LABELS.length).toBeGreaterThan(5)
    expect(new Set(NAV_GROUP_LABELS).size).toBe(NAV_GROUP_LABELS.length)
    expect(NAV_GROUP_LABELS).toEqual(expect.arrayContaining(['Clients', 'Security Assistant']))
  })

  it('keeps known labels only, deduped, in nav order', () => {
    expect(sanitizeNavOpenGroups(['Security Assistant', 'Nope', 'Clients', 'Clients', 3, null])).toEqual(['Clients', 'Security Assistant'])
    expect(sanitizeNavOpenGroups([])).toEqual([])
  })

  it('a non-array is null (never customised), not an empty list', () => {
    expect(sanitizeNavOpenGroups(null)).toBeNull()
    expect(sanitizeNavOpenGroups(undefined)).toBeNull()
    expect(sanitizeNavOpenGroups('Clients')).toBeNull()
  })
})
