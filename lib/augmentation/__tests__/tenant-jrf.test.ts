import { describe, it, expect } from 'vitest'
import { validateTenantName, validateJrfSignedOn, TENANT_NAME_MAX_LEN } from '../tenant-jrf'

describe('validateTenantName', () => {
  it('normalizes null/undefined/blank/whitespace-only to NULL', () => {
    expect(validateTenantName(null)).toEqual({ ok: true, value: null })
    expect(validateTenantName(undefined)).toEqual({ ok: true, value: null })
    expect(validateTenantName('')).toEqual({ ok: true, value: null })
    expect(validateTenantName('   ')).toEqual({ ok: true, value: null })
  })

  it('trims a real value', () => {
    expect(validateTenantName('  BDO  ')).toEqual({ ok: true, value: 'BDO' })
  })

  it('accepts exactly the max length', () => {
    const name = 'x'.repeat(TENANT_NAME_MAX_LEN)
    expect(validateTenantName(name)).toEqual({ ok: true, value: name })
  })

  it('rejects one character over the max length', () => {
    const name = 'x'.repeat(TENANT_NAME_MAX_LEN + 1)
    const res = validateTenantName(name)
    expect(res.ok).toBe(false)
    if (!res.ok) expect(res.error).toMatch(/120 characters or fewer/)
  })

  // P2-1: the DB CHECK (augmentation_reports_tenant_name_check) now rejects
  // any control character anywhere in the value — this mirrors that so a bad
  // value gets a friendly TS-level error instead of a raw Postgres one. JS
  // .trim() already strips a LEADING/TRAILING tab/newline/NBSP (all are
  // ECMAScript whitespace), so those collapse to NULL same as before — the
  // gap this closes is a control character in the MIDDLE of the string,
  // which trim() cannot touch.
  it('rejects an internal tab character', () => {
    const res = validateTenantName('BDO\tInc')
    expect(res.ok).toBe(false)
    if (!res.ok) expect(res.error).toMatch(/control character/i)
  })

  it('rejects an internal newline character', () => {
    const res = validateTenantName('BDO\nInc')
    expect(res.ok).toBe(false)
    if (!res.ok) expect(res.error).toMatch(/control character/i)
  })

  it('rejects a non-tab/newline control character (e.g. 0x01)', () => {
    const res = validateTenantName('BDO\x01Inc')
    expect(res.ok).toBe(false)
    if (!res.ok) expect(res.error).toMatch(/control character/i)
  })

  it('rejects a C1 control character (e.g. U+0085 NEL)', () => {
    const res = validateTenantName('BDO\u0085Inc')
    expect(res.ok).toBe(false)
    if (!res.ok) expect(res.error).toMatch(/control character/i)
  })

  it('a leading/trailing tab or newline still normalizes to NULL — trim() strips it before the control-char check ever runs', () => {
    expect(validateTenantName('\t')).toEqual({ ok: true, value: null })
    expect(validateTenantName('\n  ')).toEqual({ ok: true, value: null })
  })

  it('an NBSP-only value normalizes to NULL — JS trim() strips U+00A0', () => {
    expect(validateTenantName('  ')).toEqual({ ok: true, value: null })
  })

  it('an NBSP-padded value trims to the inner content, same as a space-padded one', () => {
    expect(validateTenantName(' BDO ')).toEqual({ ok: true, value: 'BDO' })
  })
})

describe('validateJrfSignedOn', () => {
  const reportDate = '2026-09-24'

  it('normalizes null/undefined/blank/whitespace-only to NULL', () => {
    expect(validateJrfSignedOn(null, reportDate)).toEqual({ ok: true, value: null })
    expect(validateJrfSignedOn(undefined, reportDate)).toEqual({ ok: true, value: null })
    expect(validateJrfSignedOn('', reportDate)).toEqual({ ok: true, value: null })
    expect(validateJrfSignedOn('   ', reportDate)).toEqual({ ok: true, value: null })
  })

  it('rejects a malformed date', () => {
    expect(validateJrfSignedOn('not-a-date', reportDate).ok).toBe(false)
    expect(validateJrfSignedOn('2026/09/24', reportDate).ok).toBe(false)
  })

  it('accepts a date signed well AFTER the report date — the normal case', () => {
    expect(validateJrfSignedOn('2026-12-01', '2026-01-01')).toEqual({ ok: true, value: '2026-12-01' })
  })

  it('accepts a date signed on the report date itself', () => {
    expect(validateJrfSignedOn(reportDate, reportDate)).toEqual({ ok: true, value: reportDate })
  })

  it('accepts a date BEFORE the report date (JRF signed ahead of the reported day)', () => {
    expect(validateJrfSignedOn('2026-09-01', reportDate)).toEqual({ ok: true, value: '2026-09-01' })
  })

  it('rejects a date before 2000-01-01', () => {
    const res = validateJrfSignedOn('1999-12-31', reportDate)
    expect(res.ok).toBe(false)
    if (!res.ok) expect(res.error).toMatch(/2000-01-01/)
  })

  it('accepts the upper bound — report_date + 366 days', () => {
    expect(validateJrfSignedOn('2027-09-25', reportDate)).toEqual({ ok: true, value: '2027-09-25' })
  })

  it('rejects a date beyond report_date + 366 days', () => {
    const res = validateJrfSignedOn('2030-01-01', reportDate)
    expect(res.ok).toBe(false)
    if (!res.ok) expect(res.error).toMatch(/too far in the future/)
  })

  it('rejects an impossible calendar date (Feb 30)', () => {
    const res = validateJrfSignedOn('2026-02-30', reportDate)
    expect(res.ok).toBe(false)
    if (!res.ok) expect(res.error).toMatch(/Invalid JRF signed date/)
  })

  it('rejects an impossible calendar date (month 13)', () => {
    const res = validateJrfSignedOn('2026-13-01', reportDate)
    expect(res.ok).toBe(false)
    if (!res.ok) expect(res.error).toMatch(/Invalid JRF signed date/)
  })

  it('rejects Feb 29 on a non-leap year (2026)', () => {
    const res = validateJrfSignedOn('2026-02-29', reportDate)
    expect(res.ok).toBe(false)
    if (!res.ok) expect(res.error).toMatch(/Invalid JRF signed date/)
  })

  it('accepts Feb 29 on a leap year (2028)', () => {
    // Use a report date close enough that 2028-02-29 falls within the
    // report_date + 366-day lookahead bound, isolating the calendar check.
    expect(validateJrfSignedOn('2028-02-29', '2027-06-01')).toEqual({ ok: true, value: '2028-02-29' })
  })
})
