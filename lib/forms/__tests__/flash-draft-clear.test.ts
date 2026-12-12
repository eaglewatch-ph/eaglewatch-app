/**
 * @vitest-environment jsdom
 */
import { describe, it, expect, beforeEach, vi } from 'vitest'
import type { LocalSession } from '@/lib/offline/local-session'

const cookie = vi.hoisted(() => ({ session: { kind: 'unknown' } as LocalSession }))
vi.mock('@/lib/offline/local-session', () => ({ localSessionUser: () => cookie.session }))
import { draftPrefixesForFlash, clearDraftsForFlash } from '@/lib/forms/flash-draft-clear'
import { writeDraft } from '@/lib/forms/draft-storage'

describe('draftPrefixesForFlash', () => {
  it('maps a flash key to its formId prefixes', () => {
    expect(draftPrefixesForFlash('uir_submitted')).toEqual(['ew:draft:v1:guard-uir:'])
    expect(draftPrefixesForFlash('soundoff_submitted')).toEqual(['ew:draft:v1:guard-soundoff:'])
  })
  it('returns [] for unmapped keys (saved, deleted, ok, unknown)', () => {
    expect(draftPrefixesForFlash('saved')).toEqual([])
    expect(draftPrefixesForFlash('nope')).toEqual([])
  })
  it('maps the new PR4b SA-form flash keys to their formId prefixes', () => {
    expect(draftPrefixesForFlash('critical_incident_submitted')).toEqual(['ew:draft:v1:sa-critical-incident:'])
    expect(draftPrefixesForFlash('sa_insp_det_mcdo_submitted')).toEqual(['ew:draft:v1:sa-inspection-det-mcdo:'])
    expect(draftPrefixesForFlash('sa_insp_det_ps_submitted')).toEqual(['ew:draft:v1:sa-inspection-det-ps:'])
    expect(draftPrefixesForFlash('sa_other_activity_submitted')).toEqual(['ew:draft:v1:sa-other-activity:'])
    expect(draftPrefixesForFlash('beyond12_submitted')).toEqual(['ew:draft:v1:beyond-12-hours:'])
    expect(draftPrefixesForFlash('sa_soundoff_submitted')).toEqual(['ew:draft:v1:sa-soundoff:'])
    expect(draftPrefixesForFlash('sa_insp_sp_mcdo_submitted')).toEqual(['ew:draft:v1:sa-inspection-sp-mcdo:'])
    expect(draftPrefixesForFlash('sa_insp_sp_ps_submitted')).toEqual(['ew:draft:v1:sa-inspection-sp-ps:'])
  })
  it('does NOT clear guard-soundoff when an SA soundoff lands (distinct keys)', () => {
    expect(draftPrefixesForFlash('sa_soundoff_submitted')).not.toContain('ew:draft:v1:guard-soundoff:')
  })
})

describe('clearDraftsForFlash', () => {
  beforeEach(() => {
    localStorage.clear()
    cookie.session = { kind: 'unknown' }
  })

  function seed() {
    writeDraft('ew:draft:v1:guard-uir:u1', { a: '1' }, Date.now())
    writeDraft('ew:draft:v1:guard-uir:u2', { a: '2' }, Date.now())
    writeDraft('ew:draft:v1:guard-uir-revise:u1:r1', { a: '3' }, Date.now())
    writeDraft('ew:draft:v1:guard-soundoff:u1', { a: '4' }, Date.now())
  }

  it.each([{ kind: 'unknown' }, { kind: 'signed-out' }] as LocalSession[])(
    '%o cookie: clears all users\' drafts for the mapped form (over-clear beats a re-sendable duplicate), leaves others',
    (session) => {
      cookie.session = session
      seed()
      clearDraftsForFlash('uir_submitted')
      expect(localStorage.getItem('ew:draft:v1:guard-uir:u1')).toBeNull()
      expect(localStorage.getItem('ew:draft:v1:guard-uir:u2')).toBeNull()
      // prefix ends with ':' so the -revise namespace must NOT be swept
      expect(localStorage.getItem('ew:draft:v1:guard-uir-revise:u1:r1')).not.toBeNull()
      expect(localStorage.getItem('ew:draft:v1:guard-soundoff:u1')).not.toBeNull()
    },
  )

  it('user A cookie: clears A\'s draft, leaves B\'s (a shared phone)', () => {
    cookie.session = { kind: 'user', id: 'u1' }
    seed()
    clearDraftsForFlash('uir_submitted')
    expect(localStorage.getItem('ew:draft:v1:guard-uir:u1')).toBeNull()
    expect(localStorage.getItem('ew:draft:v1:guard-uir:u2')).not.toBeNull()
    expect(localStorage.getItem('ew:draft:v1:guard-uir-revise:u1:r1')).not.toBeNull()
    expect(localStorage.getItem('ew:draft:v1:guard-soundoff:u1')).not.toBeNull()
  })

  it("user A cookie: also clears A's upload subkeys (:photos), never B's or another form's (R1-B2)", () => {
    cookie.session = { kind: 'user', id: 'u1' }
    seed()
    writeDraft('ew:draft:v1:guard-uir:u1:photos', { photos: 'x' }, Date.now())
    writeDraft('ew:draft:v1:guard-uir:u2:photos', { photos: 'x' }, Date.now())
    writeDraft('ew:draft:v1:guard-soundoff:u1:photos', { photos: 'x' }, Date.now())
    clearDraftsForFlash('uir_submitted')
    expect(localStorage.getItem('ew:draft:v1:guard-uir:u1:photos')).toBeNull()
    expect(localStorage.getItem('ew:draft:v1:guard-uir:u2:photos')).not.toBeNull()
    expect(localStorage.getItem('ew:draft:v1:guard-soundoff:u1:photos')).not.toBeNull()
  })

  it('is a no-op for unmapped keys', () => {
    writeDraft('ew:draft:v1:guard-uir:u1', { a: '1' }, Date.now())
    clearDraftsForFlash('deleted')
    expect(localStorage.getItem('ew:draft:v1:guard-uir:u1')).not.toBeNull()
  })
})

// Beyond 12 supervisor report: ONE draft per detachment, `draftKey('beyond-12-supervisor', user, 'det:<id>')` (+ ':'-subkeys).
describe('clearDraftsForFlash — draft_scope (R2-3)', () => {
  const D1 = 'det:11111111-1111-4111-8111-111111111111'
  const D2 = 'det:22222222-2222-4222-8222-222222222222'
  const key = (user: string, scope: string, sub = '') => `ew:draft:v1:beyond-12-supervisor:${user}:${scope}${sub}`

  beforeEach(() => {
    localStorage.clear()
    cookie.session = { kind: 'unknown' }
    for (const user of ['u1', 'u2']) for (const scope of [D1, D2]) writeDraft(key(user, scope), { a: '1' }, Date.now())
    writeDraft(key('u1', D1, ':photos'), { a: '1' }, Date.now())
    writeDraft('ew:draft:v1:guard-uir:u1', { a: '1' }, Date.now())
  })

  it('maps the flash key to the form', () => {
    expect(draftPrefixesForFlash('beyond12_sent')).toEqual(['ew:draft:v1:beyond-12-supervisor:'])
  })

  it('signed-in user: clears only that detachment\'s draft (and its subkeys); the other detachment and other users stay', () => {
    cookie.session = { kind: 'user', id: 'u1' }
    clearDraftsForFlash('beyond12_sent', D1)
    expect(localStorage.getItem(key('u1', D1))).toBeNull()
    expect(localStorage.getItem(key('u1', D1, ':photos'))).toBeNull()
    expect(localStorage.getItem(key('u1', D2))).not.toBeNull()
    expect(localStorage.getItem(key('u2', D1))).not.toBeNull()
    expect(localStorage.getItem('ew:draft:v1:guard-uir:u1')).not.toBeNull()
  })

  it.each([{ kind: 'unknown' }, { kind: 'signed-out' }] as LocalSession[])(
    '%o cookie: clears that detachment under each user prefix only',
    (session) => {
      cookie.session = session
      clearDraftsForFlash('beyond12_sent', D1)
      expect(localStorage.getItem(key('u1', D1))).toBeNull()
      expect(localStorage.getItem(key('u2', D1))).toBeNull()
      expect(localStorage.getItem(key('u1', D1, ':photos'))).toBeNull()
      expect(localStorage.getItem(key('u1', D2))).not.toBeNull()
      expect(localStorage.getItem(key('u2', D2))).not.toBeNull()
      expect(localStorage.getItem('ew:draft:v1:guard-uir:u1')).not.toBeNull()
    },
  )

  it('an edit success carries no flash key: nothing is cleared', () => {
    cookie.session = { kind: 'user', id: 'u1' }
    clearDraftsForFlash('deleted')
    expect(localStorage.getItem(key('u1', D1))).not.toBeNull()
    expect(localStorage.getItem(key('u1', D2))).not.toBeNull()
  })

  it('without a scope the old behaviour holds (this user\'s whole form, per-detachment drafts included)', () => {
    cookie.session = { kind: 'user', id: 'u1' }
    clearDraftsForFlash('beyond12_sent')
    expect(localStorage.getItem(key('u1', D1))).toBeNull()
    expect(localStorage.getItem(key('u1', D2))).toBeNull()
    expect(localStorage.getItem(key('u2', D1))).not.toBeNull()
  })

  it('u1 never clears u1x', () => {
    cookie.session = { kind: 'user', id: 'u1' }
    writeDraft(key('u1x', D1), { a: '1' }, Date.now())
    clearDraftsForFlash('beyond12_sent', D1)
    expect(localStorage.getItem(key('u1x', D1))).not.toBeNull()
  })
})
