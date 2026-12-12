// @vitest-environment jsdom
// lib/offline/stable-submission-id.ts: one client_submission_id per UNCHANGED submission payload (#2327).
// Production failures these catch: (a) a fresh id per tap, so a double tap or an unchanged retry files a second inspection;
// (b) an id reused for EDITED content, so an earlier (possibly committed) row's id acknowledges an edit that never landed;
// (c) per-attempt noise (AI-review token and decisions, automatic GPS re-capture, computed activity age) counted as an edit, minting a new id on a plain retry.
import { describe, it, expect, beforeEach } from 'vitest'
import { snapshotKeyOf, stableSubmissionId, type SubmissionMemo } from '../stable-submission-id'

const fdOf = (entries: Array<[string, string]>) => {
  const fd = new FormData()
  for (const [k, v] of entries) fd.append(k, v)
  return fd
}
const BASE: Array<[string, string]> = [['detachment_id', 'd1'], ['time_in', '10:00'], ['remarks', 'ok'], ['photo_url', 'https://x/a.jpg']]

beforeEach(() => { localStorage.clear() })

describe('snapshotKeyOf', () => {
  it('is the same for the same payload whatever the entry order, and ignores client_submission_id', () => {
    const a = snapshotKeyOf(fdOf([...BASE, ['client_submission_id', 'one']]))
    const b = snapshotKeyOf(fdOf([...BASE].reverse().concat([['client_submission_id', 'two']])))
    expect(a).toBe(b)
  })
  it('changes when any field changes, including a finding, a time and the photo url', () => {
    const base = snapshotKeyOf(fdOf(BASE))
    for (const [k, v] of [['remarks', 'edited'], ['time_in', '10:01'], ['photo_url', 'https://x/b.jpg'], ['detachment_id', 'd2']] as const) {
      expect(snapshotKeyOf(fdOf(BASE.map(([n, val]) => [n, n === k ? v : val] as [string, string])))).not.toBe(base)
    }
    expect(snapshotKeyOf(fdOf([...BASE, ['extra', 'x']]))).not.toBe(base)
  })
  it('ignores the per-attempt AI-review token and decisions, the automatic location fields and the computed activity age, but not the final text', () => {
    const base = snapshotKeyOf(fdOf([...BASE, ['__grammar_decisions', '[1]'], ['time_since_last_activity_mins', '12']]))
    expect(snapshotKeyOf(fdOf([...BASE, ['__grammar_decisions', '[2]'], ['__grammar_token', 't2'], ['latitude', '14.1'], ['longitude', '121.2'], ['accuracy', '9'], ['time_since_last_activity_mins', '']]))).toBe(base)
    expect(snapshotKeyOf(fdOf(BASE))).toBe(base)   // an offline / failed-kinds retry carries no decisions or activity age
    expect(snapshotKeyOf(fdOf([...BASE.slice(0, 2), ['remarks', 'edited'], ...BASE.slice(3), ['__grammar_decisions', '[1]']]))).not.toBe(base)
  })
  it('counts a pending photo by name, size and lastModified, not by its bytes', () => {
    const photo = (name: string, size: number, lastModified: number) => ({ name, size, lastModified })
    const none = snapshotKeyOf(fdOf(BASE))
    const one = snapshotKeyOf(fdOf(BASE), [photo('a.jpg', 10, 1)])
    expect(one).not.toBe(none)
    expect(snapshotKeyOf(fdOf(BASE), [photo('a.jpg', 10, 1)])).toBe(one)
    expect(snapshotKeyOf(fdOf(BASE), [photo('a.jpg', 11, 1)])).not.toBe(one)
    expect(snapshotKeyOf(fdOf(BASE), [photo('a.jpg', 10, 2)])).not.toBe(one)
    expect(snapshotKeyOf(fdOf(BASE), [photo('b.jpg', 10, 1)])).not.toBe(one)
  })
})

describe('stableSubmissionId', () => {
  const store = 'ew:draft:v1:test-form:u1:submission'
  const ref = (): { current: SubmissionMemo | null } => ({ current: null })

  it('reuses the id for the same key and mints a new one when the key changes', () => {
    const r = ref()
    const first = stableSubmissionId(r, store, 'k1', 1)
    expect(stableSubmissionId(r, store, 'k1', 2)).toBe(first)
    const edited = stableSubmissionId(r, store, 'k2', 3)
    expect(edited).not.toBe(first)
    expect(stableSubmissionId(r, store, 'k2', 4)).toBe(edited)
  })

  it('survives a remount of the same draft: a new ref reads the persisted id for the same key and ignores it for a different key', () => {
    const first = stableSubmissionId(ref(), store, 'k1', Date.now())
    expect(stableSubmissionId(ref(), store, 'k1', Date.now())).toBe(first)
    expect(stableSubmissionId(ref(), store, 'k2', Date.now())).not.toBe(first)
  })

  it('falls back to memory only when storage refuses writes and reads', () => {
    const real = Storage.prototype
    const get = real.getItem, set = real.setItem
    real.getItem = () => { throw new Error('denied') }
    real.setItem = () => { throw new Error('denied') }
    try {
      const r = ref()
      const first = stableSubmissionId(r, store, 'k1', 1)
      expect(stableSubmissionId(r, store, 'k1', 2)).toBe(first)
    } finally {
      real.getItem = get
      real.setItem = set
    }
  })
})
