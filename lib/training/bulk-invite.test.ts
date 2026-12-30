import { describe, it, expect } from 'vitest'
import {
  planBulkInvite, filterBulkCandidates, chunkTargets, isPlaceholderEmail,
  NO_CLIENT, BULK_INVITE_COHORTS, isBulkInviteCohort, type BulkCandidate,
} from './bulk-invite'

const cand = (over: Partial<BulkCandidate> & { employeeId: string }): BulkCandidate => ({
  fullName: over.employeeId.toUpperCase(),
  guardCode: null,
  email: null,
  status: 'on_duty',
  detachmentName: null,
  clientName: null,
  positions: [],
  trackNames: [],
  adminLink: false,
  ...over,
})

const cands = [
  cand({ employeeId: 'a', fullName: 'A', email: 'a@x.com' }),
  cand({ employeeId: 'b', fullName: 'B', email: null }),
  cand({ employeeId: 'c', fullName: 'C', email: 'bad' }),
]

describe('planBulkInvite', () => {
  it('keeps valid emails, flags missing + malformed, honours overrides', () => {
    const r = planBulkInvite(cands, { a: { selected: true }, b: { selected: true, emailOverride: 'b@x.com' }, c: { selected: true } })
    expect(r.valid).toEqual([{ employeeId: 'a', email: 'a@x.com' }, { employeeId: 'b', email: 'b@x.com' }])
    expect(r.invalid).toEqual([{ employeeId: 'c', reason: 'invalid_email' }])
  })
  it('skips unselected', () => {
    const r = planBulkInvite(cands, { a: { selected: false } })
    expect(r.valid).toEqual([]); expect(r.invalid).toEqual([])
  })
  it('flags a selected candidate with no email and no override as invalid', () => {
    const r = planBulkInvite(cands, { b: { selected: true } })
    expect(r.valid).toEqual([])
    expect(r.invalid).toEqual([{ employeeId: 'b', reason: 'invalid_email' }])
  })
  it('rejects placeholder @eaglewatch.com.ph addresses (even via override)', () => {
    const withPlaceholder = [...cands, cand({ employeeId: 'd', email: 'jdoe@eaglewatch.com.ph' })]
    const r = planBulkInvite(withPlaceholder, {
      d: { selected: true },
      a: { selected: true, emailOverride: 'X@EagleWatch.com.PH' },
    })
    expect(r.valid).toEqual([])
    expect(r.invalid).toEqual(
      expect.arrayContaining([
        { employeeId: 'a', reason: 'placeholder_email' },
        { employeeId: 'd', reason: 'placeholder_email' },
      ]),
    )
  })
})

describe('isPlaceholderEmail', () => {
  it('matches the placeholder domain case-insensitively, with whitespace', () => {
    expect(isPlaceholderEmail('jdoe@eaglewatch.com.ph')).toBe(true)
    expect(isPlaceholderEmail('  JDOE@EagleWatch.com.PH ')).toBe(true)
    expect(isPlaceholderEmail('jdoe@example.com')).toBe(false)
    expect(isPlaceholderEmail(null)).toBe(false)
    expect(isPlaceholderEmail('')).toBe(false)
  })
  it('only matches when the placeholder domain is the actual @-domain suffix', () => {
    // Concatenation typo (no '@' before the placeholder domain) — NOT a
    // placeholder; it's an undeliverable domain handled by the HR bad-address
    // sweep, and this filter must not pretend to cover it.
    expect(isPlaceholderEmail('x@gmail.comeaglewatch.com.ph')).toBe(false)
    expect(isPlaceholderEmail('x@eaglewatch.com.ph.gmail.com')).toBe(false)
  })
})

describe('filterBulkCandidates', () => {
  const pool = [
    cand({ employeeId: '1', fullName: 'Dela Cruz, Juan', email: 'j@x.com', clientName: 'HTI Panel', detachmentName: 'HTI Main' }),
    cand({ employeeId: '2', fullName: 'Reyes, Maria', email: 'm@x.com', clientName: 'Accenture' }),
    cand({ employeeId: '3', fullName: 'Santos, Pedro', status: 'awol_confirmed', clientName: 'HTI Panel' }),
    cand({ employeeId: '4', fullName: 'Lim, Ana', status: 'suspended' }),
    cand({ employeeId: '5', fullName: 'Tan, Jose' }),
  ]
  it('hides discipline/AWOL statuses by default, shows them when toggled on', () => {
    const off = filterBulkCandidates(pool, { search: '', clientName: '', includeDiscipline: false })
    expect(off.map((c) => c.employeeId)).toEqual(['1', '2', '5'])
    const on = filterBulkCandidates(pool, { search: '', clientName: '', includeDiscipline: true })
    expect(on.map((c) => c.employeeId)).toEqual(['1', '2', '3', '4', '5'])
  })
  it('filters by exact client, with NO_CLIENT matching clientless candidates', () => {
    const hti = filterBulkCandidates(pool, { search: '', clientName: 'HTI Panel', includeDiscipline: true })
    expect(hti.map((c) => c.employeeId)).toEqual(['1', '3'])
    const none = filterBulkCandidates(pool, { search: '', clientName: NO_CLIENT, includeDiscipline: true })
    expect(none.map((c) => c.employeeId)).toEqual(['4', '5'])
  })
  it('missingEmailOnly keeps only guards with no usable address', () => {
    const r = filterBulkCandidates(pool, { search: '', clientName: '', includeDiscipline: true, missingEmailOnly: true })
    expect(r.map((c) => c.employeeId)).toEqual(['3', '4', '5'])
  })
  it('searches name, email, and detachment case-insensitively', () => {
    expect(filterBulkCandidates(pool, { search: 'dela', clientName: '', includeDiscipline: false }).map((c) => c.employeeId)).toEqual(['1'])
    expect(filterBulkCandidates(pool, { search: 'M@X.COM', clientName: '', includeDiscipline: false }).map((c) => c.employeeId)).toEqual(['2'])
    expect(filterBulkCandidates(pool, { search: 'hti main', clientName: '', includeDiscipline: false }).map((c) => c.employeeId)).toEqual(['1'])
  })
  it('searches roster positions — the reason a candidate is in the assigned_track cohort', () => {
    const withPos = [
      cand({ employeeId: '6', fullName: 'Cruz, Ben', positions: ['Supervisor', 'Detachment Commander'] }),
      cand({ employeeId: '7', fullName: 'Uy, Carla', positions: ['Lady Guard'] }),
    ]
    expect(filterBulkCandidates(withPos, { search: 'supervisor', clientName: '', includeDiscipline: false }).map((c) => c.employeeId)).toEqual(['6'])
    expect(filterBulkCandidates(withPos, { search: 'lady', clientName: '', includeDiscipline: false }).map((c) => c.employeeId)).toEqual(['7'])
  })
})

describe('chunkTargets', () => {
  it('splits into fixed-size batches with a short tail', () => {
    expect(chunkTargets([1, 2, 3, 4, 5], 2)).toEqual([[1, 2], [3, 4], [5]])
    expect(chunkTargets([], 25)).toEqual([])
    expect(chunkTargets([1], 25)).toEqual([[1]])
  })
})

describe('isBulkInviteCohort', () => {
  it('accepts the three known cohorts', () => {
    for (const c of BULK_INVITE_COHORTS) expect(isBulkInviteCohort(c)).toBe(true)
  })
  it('rejects anything else, so a hand-typed URL param cannot widen the blast radius', () => {
    expect(isBulkInviteCohort('everyone')).toBe(false)
    expect(isBulkInviteCohort(undefined)).toBe(false)
  })
})
