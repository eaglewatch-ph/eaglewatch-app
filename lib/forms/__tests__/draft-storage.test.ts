/**
 * @vitest-environment jsdom
 */
// lib/forms/__tests__/draft-storage.test.ts
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import {
  DRAFT_PREFIX,
  draftKey,
  readDraft,
  writeDraft,
  removeDraft,
  clearDraftsByPrefix,
  isPristine,
  subscribeDraftChange,
} from '@/lib/forms/draft-storage'

describe('draftKey', () => {
  it('builds formId:userId keys under the versioned prefix', () => {
    expect(draftKey('guard-uir', 'u1')).toBe('ew:draft:v1:guard-uir:u1')
  })
  it('appends recordId when given', () => {
    expect(draftKey('guard-uir-revise', 'u1', 'r9')).toBe('ew:draft:v1:guard-uir-revise:u1:r9')
  })
  it('DRAFT_PREFIX matches the key namespace', () => {
    expect(draftKey('x', 'y').startsWith(DRAFT_PREFIX)).toBe(true)
  })
})

describe('write/read round-trip', () => {
  beforeEach(() => localStorage.clear())

  it('round-trips data through the {v, savedAt, data} envelope', () => {
    writeDraft('k', { notes: 'hello', flag: false }, Date.now())
    const got = readDraft('k')
    expect(got?.data).toEqual({ notes: 'hello', flag: false })
    expect(typeof got?.savedAt).toBe('number')
    const raw = JSON.parse(localStorage.getItem('k')!)
    expect(raw.v).toBe(1)
  })

  it('returns null for a missing key', () => {
    expect(readDraft('nope')).toBeNull()
  })

  it('purges and returns null when older than ttl', () => {
    const old = { v: 1, savedAt: Date.now() - 8 * 24 * 3600 * 1000, data: { a: 'b' } }
    localStorage.setItem('k', JSON.stringify(old))
    expect(readDraft('k')).toBeNull() // default ttl = 7 days
    expect(localStorage.getItem('k')).toBeNull()
  })

  it('honours a custom ttl', () => {
    const recent = { v: 1, savedAt: Date.now() - 1000, data: { a: 'b' } }
    localStorage.setItem('k', JSON.stringify(recent))
    expect(readDraft('k', 500)).toBeNull()
    localStorage.setItem('k', JSON.stringify(recent))
    expect(readDraft('k', 60_000)?.data).toEqual({ a: 'b' })
  })

  it('purges unparseable or wrong-envelope values', () => {
    localStorage.setItem('k1', 'not json {')
    expect(readDraft('k1')).toBeNull()
    expect(localStorage.getItem('k1')).toBeNull()
    localStorage.setItem('k2', JSON.stringify({ v: 2, savedAt: Date.now(), data: {} }))
    expect(readDraft('k2')).toBeNull()
    expect(localStorage.getItem('k2')).toBeNull()
    localStorage.setItem('k3', JSON.stringify({ savedAt: Date.now() }))
    expect(readDraft('k3')).toBeNull()
  })
})

describe('removeDraft / clearDraftsByPrefix', () => {
  beforeEach(() => localStorage.clear())

  it('removeDraft removes the key', () => {
    writeDraft('k', { a: 'b' }, Date.now())
    removeDraft('k')
    expect(localStorage.getItem('k')).toBeNull()
  })

  it('clearDraftsByPrefix removes matching keys only', () => {
    writeDraft('ew:draft:v1:guard-uir:u1', { a: '1' }, Date.now())
    writeDraft('ew:draft:v1:guard-uir:u2', { a: '2' }, Date.now())
    writeDraft('ew:draft:v1:guard-soundoff:u1', { a: '3' }, Date.now())
    localStorage.setItem('unrelated', 'x')
    clearDraftsByPrefix('ew:draft:v1:guard-uir:')
    expect(localStorage.getItem('ew:draft:v1:guard-uir:u1')).toBeNull()
    expect(localStorage.getItem('ew:draft:v1:guard-uir:u2')).toBeNull()
    expect(localStorage.getItem('ew:draft:v1:guard-soundoff:u1')).not.toBeNull()
    expect(localStorage.getItem('unrelated')).toBe('x')
  })
})

describe('isPristine', () => {
  it('true when every value is empty-ish', () => {
    expect(isPristine({})).toBe(true)
    expect(isPristine({ a: '', b: null, c: undefined, d: false, e: '   ' })).toBe(true)
  })
  it('false when any value carries content', () => {
    expect(isPristine({ a: '', b: 'x' })).toBe(false)
    expect(isPristine({ a: true })).toBe(false)
    expect(isPristine({ a: 'start' })).toBe(false)
  })
})

describe('storage failure safety', () => {
  afterEach(() => vi.restoreAllMocks())

  it('writeDraft is a no-op when setItem throws (quota / private mode)', () => {
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('QuotaExceededError')
    })
    expect(() => writeDraft('k', { a: 'b' }, Date.now())).not.toThrow()
  })

  // #776: "could not read" is not "no draft". The slot may hold another tab's, so the write at Submit stays out.
  it('writeDraft at Submit leaves the stored draft when the comparison read throws once', () => {
    localStorage.setItem('k', JSON.stringify({ v: 1, savedAt: Date.now(), data: { a: 'other tab' } }))
    vi.spyOn(Storage.prototype, 'getItem').mockImplementationOnce(() => {
      throw new Error('SecurityError')
    })
    expect(writeDraft('k', { a: 'this tab' }, Date.now(), true)).toBe(false)
    expect(localStorage.getItem('k')).toContain('other tab')
  })

  // #776: an unreadable read must not disown this page's stored draft, or an edit typed after Submit is never stored.
  it('writeDraft at Submit still stores a later edit once an unreadable slot reads again', () => {
    writeDraft('own', { a: 'A' }, Date.now())
    vi.spyOn(Storage.prototype, 'getItem').mockImplementationOnce(() => {
      throw new Error('SecurityError')
    })
    expect(writeDraft('own', { a: 'B' }, Date.now(), true)).toBe(false)
    expect(writeDraft('own', { a: 'C' }, Date.now(), true)).toBe(true)
    expect(readDraft('own')?.data).toEqual({ a: 'C' })
  })

  it('readDraft returns null when getItem throws', () => {
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
      throw new Error('SecurityError')
    })
    expect(readDraft('k')).toBeNull()
  })
})

describe('subscribeDraftChange', () => {
  beforeEach(() => localStorage.clear())

  it('fires once when a new draft appears, not on later rewrites of the same key', () => {
    const cb = vi.fn()
    const unsub = subscribeDraftChange(cb)
    writeDraft('ew:draft:v1:f:u', { a: '1' }, Date.now())
    writeDraft('ew:draft:v1:f:u', { a: '2' }, Date.now())
    expect(cb).toHaveBeenCalledTimes(1)
    unsub()
  })

  it('fires the callback when a draft is removed', () => {
    writeDraft('ew:draft:v1:f:u', { a: '1' }, Date.now())
    const cb = vi.fn()
    const unsub = subscribeDraftChange(cb)
    removeDraft('ew:draft:v1:f:u')
    expect(cb).toHaveBeenCalledTimes(1)
    unsub()
  })

  it('fires the callback when drafts are prefix-cleared', () => {
    writeDraft('ew:draft:v1:f:u', { a: '1' }, Date.now())
    const cb = vi.fn()
    const unsub = subscribeDraftChange(cb)
    clearDraftsByPrefix('ew:draft:v1:f:')
    expect(cb).toHaveBeenCalledTimes(1)
    unsub()
  })

  it('stops firing after unsubscribe', () => {
    const cb = vi.fn()
    const unsub = subscribeDraftChange(cb)
    unsub()
    removeDraft('ew:draft:v1:f:u')
    expect(cb).not.toHaveBeenCalled()
  })
})
