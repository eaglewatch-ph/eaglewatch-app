import { describe, expect, it } from 'vitest'
import { validateIdof, applySyntheticEndDate, formatCapDate } from './validate-idof'

const ok = { start_date: '2026-09-01', end_date: null, post_type: 'permanent', hours_per_day: 12 }

describe('validateIdof - Acknowledged by', () => {
  const ok = { start_date: '2026-09-01', end_date: null, post_type: 'permanent', hours_per_day: 12 }
  it('accepts null, a normal name and exactly 120 characters', () => {
    expect(validateIdof({ ...ok, accounting_confirmed_by_name: null }, { mode: 'create' })).toBeNull()
    expect(validateIdof({ ...ok, accounting_confirmed_by_name: 'Ana Reyes' }, { mode: 'create' })).toBeNull()
    expect(validateIdof({ ...ok, accounting_confirmed_by_name: 'x'.repeat(120) }, { mode: 'update' })).toBeNull()
  })
  it('refuses more than 120 characters with an actionable message on its own field', () => {
    expect(validateIdof({ ...ok, accounting_confirmed_by_name: 'x'.repeat(121) }, { mode: 'create' })).toEqual({
      error: expect.stringContaining('at most 120 characters'),
      field: 'accounting_confirmed_by_name',
    })
  })
})

describe('validateIdof', () => {
  it('accepts a valid permanent line (both modes)', () => {
    expect(validateIdof(ok, { mode: 'create' })).toBeNull()
    expect(validateIdof(ok, { mode: 'update', original: null })).toBeNull()
  })

  it.each([null, undefined, '', '  ', '2026-9-1', '09/01/2026', '2026-02-30'])(
    'rejects start_date %j on start_date', (v) => {
      expect(validateIdof({ ...ok, start_date: v as string | null }, { mode: 'create' }))
        .toEqual({ error: 'Pick a start date.', field: 'start_date' })
    },
  )

  it('requires an end date for a NEW temporary IDOF', () => {
    expect(validateIdof({ ...ok, post_type: 'temporary' }, { mode: 'create' }))
      .toEqual({ error: 'A temporary IDOF needs an end date.', field: 'end_date' })
  })

  it('lets an UPDATE of a temporary row without an end date through (imported rows)', () => {
    expect(validateIdof(
      { ...ok, post_type: 'temporary' },
      { mode: 'update', original: { end_date: null, synthetic_end_date: true } },
    )).toBeNull()
  })

  it('rejects blanking the REAL end date of a temporary row on UPDATE', () => {
    expect(validateIdof(
      { ...ok, post_type: 'temporary' },
      { mode: 'update', original: { end_date: '2026-12-31', synthetic_end_date: false } },
    )).toEqual({ error: 'A temporary IDOF needs an end date.', field: 'end_date' })
    expect(validateIdof(
      { ...ok, post_type: 'temporary' },
      { mode: 'update', original: { end_date: '2026-12-31' } },
    )).toEqual({ error: 'A temporary IDOF needs an end date.', field: 'end_date' })
  })

  it('rejects switching a non-temporary row to temporary on UPDATE without an end date', () => {
    const temp = { ...ok, post_type: 'temporary' }
    expect(validateIdof(temp, { mode: 'update', original: { end_date: null, post_type: 'permanent' } }))
      .toEqual({ error: 'A temporary IDOF needs an end date.', field: 'end_date' })
    // with a date it passes; an originally-temporary row without one stays exempt
    expect(validateIdof({ ...temp, end_date: '2026-10-01' }, { mode: 'update', original: { end_date: null, post_type: 'permanent' } })).toBeNull()
    expect(validateIdof(temp, { mode: 'update', original: { end_date: null, post_type: 'temporary' } })).toBeNull()
  })

  it('still lets UPDATE through when the original end date was synthetic or null, or a date is given', () => {
    const temp = { ...ok, post_type: 'temporary' }
    expect(validateIdof(temp, { mode: 'update', original: { end_date: '2026-12-31', synthetic_end_date: true } })).toBeNull()
    expect(validateIdof(temp, { mode: 'update', original: { end_date: null } })).toBeNull()
    expect(validateIdof({ ...temp, end_date: '2026-10-01' }, { mode: 'update', original: { end_date: '2026-12-31' } })).toBeNull()
    // a permanent row may have its end date cleared
    expect(validateIdof(ok, { mode: 'update', original: { end_date: '2026-12-31' } })).toBeNull()
  })

  it('accepts a temporary IDOF with an end date on or after the start', () => {
    expect(validateIdof({ ...ok, post_type: 'temporary', end_date: '2026-09-01' }, { mode: 'create' })).toBeNull()
    expect(validateIdof({ ...ok, post_type: 'temporary', end_date: '2026-09-30' }, { mode: 'create' })).toBeNull()
  })

  it.each(['create', 'update'] as const)('rejects an end date before the start date in %s mode', (mode) => {
    expect(validateIdof({ ...ok, end_date: '2026-08-31' }, { mode }))
      .toEqual({ error: "End date can't be before the start date.", field: 'end_date' })
  })

  it('rejects a malformed end date', () => {
    expect(validateIdof({ ...ok, end_date: 'soon' }, { mode: 'create' }))
      .toEqual({ error: 'Pick a valid end date.', field: 'end_date' })
  })

  it.each([0, -1, 24.5, 25, NaN, Infinity])('rejects hours_per_day %s', (h) => {
    expect(validateIdof({ ...ok, hours_per_day: h }, { mode: 'create' })?.field).toBe('hours_per_day')
  })

  it.each([0.5, 8, 12, 24])('accepts hours_per_day %s', (h) => {
    expect(validateIdof({ ...ok, hours_per_day: h }, { mode: 'create' })).toBeNull()
  })

  it('reports the first failing field in form order (start date before end date before hours)', () => {
    expect(validateIdof({ start_date: '', end_date: '2020-01-01', post_type: 'temporary', hours_per_day: 99 }, { mode: 'create' })?.field)
      .toBe('start_date')
    expect(validateIdof({ ...ok, end_date: '2026-01-01', hours_per_day: 99 }, { mode: 'create' })?.field)
      .toBe('end_date')
  })
})

describe('validateIdof — blank end date on a synthetic-end-date row', () => {
  const orig = { end_date: '2023-12-31', synthetic_end_date: true, post_type: 'permanent' }

  it('counts the kept capped date as "has an end date" when the edit turns the row temporary', () => {
    expect(validateIdof({ ...ok, start_date: '2023-05-01', post_type: 'temporary' }, { mode: 'update', original: orig })).toBeNull()
  })

  const capErr = {
    error: 'This imported line has an auto-filled end date of 31 Dec 2023. Enter its real end date to move the start date past it.',
    field: 'end_date',
  }

  it('rejects a start date moved past the hidden cap while End Date is blank', () => {
    expect(validateIdof({ ...ok, start_date: '2026-09-01' }, { mode: 'update', original: orig })).toEqual(capErr)
  })

  it('keeps the cap (passes) when the start date is before or equal to it', () => {
    expect(validateIdof({ ...ok, start_date: '2023-05-01' }, { mode: 'update', original: orig })).toBeNull()
    expect(validateIdof({ ...ok, start_date: '2023-12-31' }, { mode: 'update', original: orig })).toBeNull()
  })

  it('passes a start past the cap when a real end date is typed', () => {
    expect(validateIdof({ ...ok, start_date: '2026-09-01', end_date: '2026-12-01' }, { mode: 'update', original: orig })).toBeNull()
  })

  it('does not apply to a non-synthetic row or to a synthetic row with no stored end date', () => {
    expect(validateIdof({ ...ok, start_date: '2026-09-01' }, { mode: 'update', original: { end_date: '2023-12-31', synthetic_end_date: false, post_type: 'permanent' } })).toBeNull()
    expect(validateIdof({ ...ok, start_date: '2026-09-01' }, { mode: 'update', original: { end_date: null, synthetic_end_date: true, post_type: 'permanent' } })).toBeNull()
  })

  it('formats the cap date from the string alone (no locale)', () => {
    expect(formatCapDate('2023-12-31')).toBe('31 Dec 2023')
    expect(formatCapDate('2024-01-05')).toBe('5 Jan 2024')
  })

  it('still rejects a typed end date before the start', () => {
    expect(validateIdof({ ...ok, end_date: '2026-08-01' }, { mode: 'update', original: orig }))
      .toEqual({ error: "End date can't be before the start date.", field: 'end_date' })
  })
})

describe('applySyntheticEndDate', () => {
  const payload = { end_date: null as string | null, remarks: 'x' }

  it('blank end date on a synthetic row: drops end_date from the payload and leaves synthetic_end_date alone', () => {
    const out = applySyntheticEndDate(payload, { synthetic_end_date: true })
    expect(out).toEqual({ remarks: 'x' })
    expect('end_date' in out).toBe(false)
    expect('synthetic_end_date' in out).toBe(false)
  })

  it('real end date on a synthetic row: keeps it and clears synthetic_end_date', () => {
    expect(applySyntheticEndDate({ ...payload, end_date: '2024-02-01' }, { synthetic_end_date: true }))
      .toEqual({ remarks: 'x', end_date: '2024-02-01', synthetic_end_date: false })
  })

  it.each([{ synthetic_end_date: false }, { synthetic_end_date: null }, {}, null])(
    'non-synthetic original %j: payload returned untouched', (orig) => {
      const out = applySyntheticEndDate(payload, orig as { synthetic_end_date?: boolean | null } | null)
      expect(out).toEqual({ end_date: null, remarks: 'x' })
      expect('synthetic_end_date' in out).toBe(false)
    },
  )
})
