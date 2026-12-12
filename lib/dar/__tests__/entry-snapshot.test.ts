import { describe, it, expect } from 'vitest'
import { sameFields, type FieldSnapshot } from '../entry-snapshot'

const base: FieldSnapshot = {
  guardId: '11111111-1111-1111-1111-111111111111',
  statusCode: 'present',
  timeIn: '2026-09-04T00:00:00.000Z',
  timeOut: '2026-09-04T12:00:00.000Z',
  unmannedReason: null,
}

const withField = (p: Partial<FieldSnapshot>): FieldSnapshot => ({ ...base, ...p })

describe('lib/dar/entry-snapshot sameFields', () => {
  it('a row compared with itself is unchanged', () => {
    expect(sameFields(base, { ...base })).toBe(true)
  })

  // The whole point of the helper: these are the cases where replaying the
  // supervisor's edit is safe because nobody actually wrote anything new.
  it('treats null / empty / whitespace unmanned reasons as the same', () => {
    expect(sameFields(withField({ unmannedReason: null }), withField({ unmannedReason: '' }))).toBe(true)
    expect(sameFields(withField({ unmannedReason: '' }), withField({ unmannedReason: '   ' }))).toBe(true)
    expect(sameFields(withField({ unmannedReason: null }), withField({ unmannedReason: '  ' }))).toBe(true)
  })

  it('a real unmanned reason is not the same as none', () => {
    expect(sameFields(withField({ unmannedReason: null }), withField({ unmannedReason: 'no reliever' }))).toBe(false)
  })

  it('differing unmanned reasons differ', () => {
    expect(sameFields(withField({ unmannedReason: 'no reliever' }), withField({ unmannedReason: 'guard sick' }))).toBe(false)
  })

  // Each editable field must be able to block a replay on its own — a miss
  // here is a silently overwritten edit, not a cosmetic bug.
  it('any single changed field blocks the replay', () => {
    expect(sameFields(base, withField({ guardId: '22222222-2222-2222-2222-222222222222' }))).toBe(false)
    expect(sameFields(base, withField({ guardId: null }))).toBe(false)
    expect(sameFields(base, withField({ statusCode: 'VL' }))).toBe(false)
    expect(sameFields(base, withField({ timeIn: '2026-09-04T01:00:00.000Z' }))).toBe(false)
    expect(sameFields(base, withField({ timeIn: null }))).toBe(false)
    expect(sameFields(base, withField({ timeOut: '2026-09-04T13:00:00.000Z' }))).toBe(false)
    expect(sameFields(base, withField({ timeOut: null }))).toBe(false)
  })

  it('an unmanned row matches another unmanned row with the same reason', () => {
    const unmanned = withField({ guardId: null, statusCode: 'present', unmannedReason: 'no reliever' })
    expect(sameFields(unmanned, { ...unmanned })).toBe(true)
  })

  it('is symmetric', () => {
    const other = withField({ statusCode: 'SL' })
    expect(sameFields(base, other)).toBe(sameFields(other, base))
    expect(sameFields(base, { ...base })).toBe(sameFields({ ...base }, base))
  })
})

// The same instant reaches sameFields in three spellings once the roster
// pre-fill is anchored client-side: `+08:00` from normalizeTimeForSave, `Z`
// from phtLocalToIso, and Postgres' own `2026-09-04 00:00:00+00` on a conflict
// re-read. String equality reported a change nobody made, which turned a safe
// replay into a conflict banner.
describe('lib/dar/entry-snapshot sameFields — time spellings', () => {
  it('matches a +08:00 anchored pre-fill against the same instant in UTC', () => {
    expect(sameFields(
      withField({ timeIn: '2026-09-04T08:00:00+08:00' }),
      withField({ timeIn: '2026-09-04T00:00:00.000Z' }),
    )).toBe(true)
  })

  it("matches Postgres' space-separated two-digit-offset rendering", () => {
    expect(sameFields(
      withField({ timeIn: '2026-09-04 00:00:00+00' }),
      withField({ timeIn: '2026-09-04T00:00:00.000Z' }),
    )).toBe(true)
  })

  it('still reports a genuinely different instant as changed', () => {
    expect(sameFields(
      withField({ timeIn: '2026-09-04T08:00:00+08:00' }),
      withField({ timeIn: '2026-09-04T09:00:00+08:00' }),
    )).toBe(false)
  })

  it('null on one side only is a change', () => {
    expect(sameFields(withField({ timeOut: null }), base)).toBe(false)
  })

  it('null on both sides is not a change', () => {
    expect(sameFields(withField({ timeOut: null }), withField({ timeOut: null }))).toBe(true)
  })

  it('an unparseable value is never silently equal to a real instant', () => {
    expect(sameFields(withField({ timeIn: 'not a time' }), base)).toBe(false)
  })
})
