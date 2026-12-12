import { describe, it, expect } from 'vitest'
import {
  DOC201_ASOF_BOUND_KEYS,
  inferAsOfDate,
  asOfStaleness,
} from './infer-file-date'
import { DOC201_DOC_KEYS, type Doc201DocKey } from './expiry'
import type { Doc201ParsedRow } from './types'

function row(expiries: Partial<Record<Doc201DocKey, string | null>>, i = 1): Doc201ParsedRow {
  const full = {} as Record<Doc201DocKey, string | null>
  for (const k of DOC201_DOC_KEYS) full[k] = expiries[k] ?? null
  return {
    rowIndex: i,
    guardCode: `g${i}`,
    licenseExpiry: null,
    name: `Guard ${i}`,
    fileStatus: 'on_duty',
    detachmentName: null,
    expiries: full,
  }
}

const UPLOADED = '2026-09-11'

describe('inferAsOfDate', () => {
  it('returns null when no bounded document carries a date', () => {
    expect(inferAsOfDate([row({}), row({})], UPLOADED)).toBeNull()
  })

  it('dates the export from the newest implied issue date (expiry − 12 months)', () => {
    const got = inferAsOfDate([
      row({ nbi_clearance: '2027-09-11' }, 1),
      row({ drug_test: '2027-08-25' }, 2),
    ], UPLOADED)
    expect(got?.earliestAsOf).toBe('2026-09-11')
    expect(got?.supportingDocs).toBe(1)
  })

  // The whole point of the bound: a document cannot be issued after the export
  // was taken, so the inferred date can never be in the future.
  it('never returns a date after the upload day', () => {
    const got = inferAsOfDate([row({ nbi_clearance: '2030-01-01' })], UPLOADED)
    expect(got).toBeNull()
  })

  // HR's real typos: an NBI keyed as 2105-07-14 and a licence as 2208-09-20.
  // Using the raw maximum would date this export to 2104.
  it('discards a far-future typo instead of letting it set the date', () => {
    const got = inferAsOfDate([
      row({ nbi_clearance: '2105-07-14' }, 1),
      row({ nbi_clearance: '2027-09-02' }, 2),
    ], UPLOADED)
    expect(got?.earliestAsOf).toBe('2026-09-02')
  })

  it('ignores multi-year document types, which cannot bound anything', () => {
    // Neuro-Psych runs 5 years in this data (max 2031) and LESC longer still;
    // treating either as annual would date every export years into the future.
    expect(DOC201_ASOF_BOUND_KEYS).not.toContain('neuro_psych')
    const got = inferAsOfDate([row({ neuro_psych: '2031-09-09' })], UPLOADED)
    expect(got).toBeNull()
  })

  it('counts how many documents support and corroborate the date', () => {
    const got = inferAsOfDate([
      row({ nbi_clearance: '2027-09-11' }, 1),
      row({ nbi_clearance: '2027-09-11' }, 2),
      row({ drug_test: '2027-09-05' }, 3),   // 6 days before → corroborates
      row({ police_clearance: '2027-03-10' }, 4), // months earlier → does not
    ], UPLOADED)
    expect(got?.earliestAsOf).toBe('2026-09-11')
    expect(got?.supportingDocs).toBe(2)
    expect(got?.corroboratingDocs).toBe(3)
  })

  it('samples the newest evidence, newest first, with labels', () => {
    const got = inferAsOfDate([
      row({ drug_test: '2027-09-05' }, 1),
      row({ nbi_clearance: '2027-09-11' }, 2),
    ], UPLOADED)
    expect(got?.sample[0]).toMatchObject({
      key: 'nbi_clearance',
      label: 'NBI',
      expiry: '2027-09-11',
      impliedIssue: '2026-09-11',
    })
    expect(got?.sample[1]?.impliedIssue).toBe('2026-09-05')
  })

  // Leap-day arithmetic must err EARLIER (a weaker bound), never later —
  // a bound one day too strong invents a one-day staleness that isn't there.
  it('clamps a 29 Feb expiry back to 28 Feb rather than rolling into March', () => {
    const got = inferAsOfDate([row({ nbi_clearance: '2028-02-29' })], '2027-06-01')
    expect(got?.earliestAsOf).toBe('2027-02-28')
  })
})

describe('asOfStaleness', () => {
  const inferred = inferAsOfDate([row({ nbi_clearance: '2027-09-11' })], UPLOADED)

  it('reports nothing when the filename date is on or after the bound', () => {
    expect(asOfStaleness('2026-09-11', inferred)).toBeNull()
    expect(asOfStaleness('2026-09-20', inferred)).toBeNull()
  })

  it('reports the gap when the filename date is provably too early', () => {
    expect(asOfStaleness('2026-08-27', inferred)?.staleByDays).toBe(15)
  })

  it('reports the bound for a filename carrying no date at all', () => {
    expect(asOfStaleness(null, inferred)?.staleByDays).toBeNull()
    expect(asOfStaleness(null, inferred)?.suggested).toBe('2026-09-11')
  })

  it('reports nothing when the file gave no usable evidence', () => {
    expect(asOfStaleness('2026-08-27', null)).toBeNull()
  })
})
