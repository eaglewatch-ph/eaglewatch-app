import { describe, expect, it } from 'vitest'
import { changedRequirementUnits } from './fields'
import { OPENED_FIELD, parseRequirementValues, readOpenedRequirements, readRequirementValues } from './parse'

const fdOf = (o: Record<string, string>) => {
  const fd = new FormData()
  for (const [k, v] of Object.entries(o)) fd.set(k, v)
  return fd
}
const valuesOf = (o: Record<string, string>, units?: Parameters<typeof parseRequirementValues>[1]) => {
  const r = parseRequirementValues(fdOf(o), units)
  if ('error' in r) throw new Error(r.error)
  return r.values
}

describe('parseRequirementValues', () => {
  // Failure caught: a blank field saved as 0 / "" / No (the site would stop following its client), or a chosen No saved as blank.
  it('blank is unset; 0, "false" and "None" are values', () => {
    expect(valuesOf({ ojt_days: '0', ojt_allowance: 'false', ppe_exposed: '', height_req: '  ', additional_req: 'None' }))
      .toMatchObject({ ojt_days: 0, ojt_allowance: false, ppe_exposed: null, height_req: null, additional_req: 'None', iot_required: null })
  })

  // Failure caught: a height stored under a lady-guard No or under "same as client".
  it('keeps the LG height only on Yes', () => {
    expect(valuesOf({ lady_guard_required: 'true', lg_height_req: "5'3" }).lg_height_req).toBe("5'3")
    expect(valuesOf({ lady_guard_required: 'false', lg_height_req: "5'3" }).lg_height_req).toBeNull()
    expect(valuesOf({ lady_guard_required: '', lg_height_req: "5'3" }).lg_height_req).toBeNull()
  })

  // Failure caught: the database refusing a save with raw text, or a junk value silently turned into "same as client".
  it.each([
    [{ ojt_days: '61' }, /OJT days/], [{ ojt_days: '1.5' }, /OJT days/], [{ ojt_days: 'abc' }, /OJT days/],
    [{ min_years_experience: '-1' }, /Min\. years/], [{ iot_required: 'on' }, /IOT/],
  ])('refuses %o', (input: Record<string, string>, message) => {
    expect(parseRequirementValues(fdOf(input))).toEqual({ error: expect.stringMatching(message) })
  })

  // Failure caught: a stored 45325 OJT days (a mistyped date) blocking every other edit of that site.
  it('checks only the units being written', () => {
    expect(valuesOf({ ojt_days: '45325' }, ['height_req']).ojt_days).toBe(45325)
  })
})

describe('readOpenedRequirements', () => {
  // Failure caught: a multi-line note read as edited on every save (the browser posts CRLF), undoing another editor's switch to follow.
  it('a stored multi-line note posted back with CRLF is not a change', () => {
    const stored = readRequirementValues((c) => (c === 'additional_req' ? 'Drug test\nNeuro exam' : null))
    const fd = fdOf({ [OPENED_FIELD]: JSON.stringify(stored), additional_req: 'Drug test\r\nNeuro exam' })
    expect(changedRequirementUnits(readOpenedRequirements(fd)!, readRequirementValues((c) => fd.get(c)))).toEqual([])
  })

  // Failure caught: a tab loaded before the deploy (no hidden field, or a broken one) treated as "opened with everything blank".
  it('is null without the field, for junk and for a partial object', () => {
    for (const raw of [undefined, '', 'not json', 'null', '{"ojt_days":3}']) {
      expect(readOpenedRequirements(fdOf(raw === undefined ? {} : { [OPENED_FIELD]: raw }))).toBeNull()
    }
  })
})
