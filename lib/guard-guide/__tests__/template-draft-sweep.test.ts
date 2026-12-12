/**
 * @vitest-environment jsdom
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { TEMPLATE_DRAFT_TTL_MS, sweepStaleTemplateDrafts, templateDraftKey } from '../template-draft'
import { writeDraft } from '@/lib/forms/draft-storage'

const NOW = Date.UTC(2026, 10, 12, 12, 0)
const DATA = { values: { a: 'x' }, opened: [] }

describe('sweepStaleTemplateDrafts', () => {
  beforeEach(() => localStorage.clear())

  it('removes this viewer’s expired drafts and drafts of another guide version, keeps fresh current ones', () => {
    const fresh = templateDraftKey('sound-off', 'v2', 'u1')
    const expired = templateDraftKey('leave-application', 'v2', 'u1')
    const oldVersion = templateDraftKey('sound-off', 'v1', 'u1')
    writeDraft(fresh, DATA, NOW - 1000)
    writeDraft(expired, DATA, NOW - TEMPLATE_DRAFT_TTL_MS - 1)
    writeDraft(oldVersion, DATA, NOW - 1000)

    sweepStaleTemplateDrafts('u1', 'v2', NOW)

    expect(localStorage.getItem(fresh)).not.toBeNull()
    expect(localStorage.getItem(expired)).toBeNull()
    expect(localStorage.getItem(oldVersion)).toBeNull()
  })

  it('keeps drafts of a NEWER guide version (a newer page saved them) and removes older ones', () => {
    const newer = templateDraftKey('sound-off', '2026-12-01', 'u1')
    const older = templateDraftKey('sound-off', '2026-10-01', 'u1')
    const current = templateDraftKey('sound-off', '2026-11-12', 'u1')
    const newerExpired = templateDraftKey('leave-application', '2026-12-01', 'u1')
    writeDraft(newer, DATA, NOW - 1000)
    writeDraft(older, DATA, NOW - 1000)
    writeDraft(current, DATA, NOW - 1000)
    writeDraft(newerExpired, DATA, NOW - TEMPLATE_DRAFT_TTL_MS - 1)

    sweepStaleTemplateDrafts('u1', '2026-11-12', NOW)

    expect(localStorage.getItem(newer)).not.toBeNull()
    expect(localStorage.getItem(newerExpired)).toBeNull() // newer version, but past the 12 h TTL
    expect(localStorage.getItem(current)).not.toBeNull()
    expect(localStorage.getItem(older)).toBeNull()
  })

  it('drops an unreadable draft of a newer guide version too', () => {
    const k = templateDraftKey('sound-off', '2026-12-01', 'u1')
    localStorage.setItem(k, '{not json')
    sweepStaleTemplateDrafts('u1', '2026-11-12', NOW)
    expect(localStorage.getItem(k)).toBeNull()
  })

  it('sweeps an unparseable version as before', () => {
    const odd = templateDraftKey('sound-off', 'beta', 'u1')
    writeDraft(odd, DATA, NOW - 1000)
    sweepStaleTemplateDrafts('u1', '2026-11-12', NOW)
    expect(localStorage.getItem(odd)).toBeNull()
  })

  it('never touches another user’s keys, even stale ones, nor other forms’ drafts', () => {
    const otherUser = templateDraftKey('sound-off', 'v1', 'u2')
    const otherUserExpired = templateDraftKey('sound-off', 'v2', 'u2')
    const otherForm = 'ew:draft:v1:guard-uir:u1'
    writeDraft(otherUser, DATA, NOW - 1000)
    writeDraft(otherUserExpired, DATA, NOW - TEMPLATE_DRAFT_TTL_MS - 1)
    writeDraft(otherForm, DATA, NOW - TEMPLATE_DRAFT_TTL_MS - 1)

    sweepStaleTemplateDrafts('u1', 'v2', NOW)

    expect(localStorage.getItem(otherUser)).not.toBeNull()
    expect(localStorage.getItem(otherUserExpired)).not.toBeNull()
    expect(localStorage.getItem(otherForm)).not.toBeNull()
  })

  it('does not match a viewer id that merely ends with the same characters', () => {
    const k = templateDraftKey('sound-off', 'v1', 'xu1')
    writeDraft(k, DATA, NOW - 1000)
    sweepStaleTemplateDrafts('u1', 'v2', NOW)
    expect(localStorage.getItem(k)).not.toBeNull()
  })

  it('drops an unreadable draft of the current version', () => {
    const k = templateDraftKey('sound-off', 'v2', 'u1')
    localStorage.setItem(k, '{not json')
    sweepStaleTemplateDrafts('u1', 'v2', NOW)
    expect(localStorage.getItem(k)).toBeNull()
  })

  it('does nothing without a viewer id, and ignores storage that throws', () => {
    const k = templateDraftKey('sound-off', 'v1', 'u1')
    writeDraft(k, DATA, NOW)
    sweepStaleTemplateDrafts('', 'v2', NOW)
    expect(localStorage.getItem(k)).not.toBeNull()

    const spy = vi.spyOn(Storage.prototype, 'key').mockImplementation(() => {
      throw new Error('denied')
    })
    expect(() => sweepStaleTemplateDrafts('u1', 'v2', NOW)).not.toThrow()
    spy.mockRestore()
  })
})
