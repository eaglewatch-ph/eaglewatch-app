import { describe, it, expect } from 'vitest'
import { parseAutogenEnabled, parseAutogenDay, parseEmailPaused, parseReminderDay, parseAutogenMax, parseAutoEmailMaster, parseEmailMax, DDO_EMAIL_MAX_DEFAULT, parseSignatoryVisible } from './settings'

describe('parseAutogenEnabled', () => {
  it("is true for canonical 'true' and the raw checkbox 'on'", () => {
    expect(parseAutogenEnabled('true')).toBe(true)
    expect(parseAutogenEnabled('on')).toBe(true)
    expect(parseAutogenEnabled('false')).toBe(false)
    expect(parseAutogenEnabled('')).toBe(false)
    expect(parseAutogenEnabled(null)).toBe(false)
    expect(parseAutogenEnabled('1')).toBe(false)
  })
})

describe('parseAutogenDay', () => {
  it('clamps to 1–31, defaulting to 1', () => {
    expect(parseAutogenDay('1')).toBe(1)
    expect(parseAutogenDay('15')).toBe(15)
    expect(parseAutogenDay('31')).toBe(31)
    expect(parseAutogenDay('0')).toBe(1)
    expect(parseAutogenDay('32')).toBe(1)
    expect(parseAutogenDay('')).toBe(1)
    expect(parseAutogenDay(null)).toBe(1)
    expect(parseAutogenDay('abc')).toBe(1)
    expect(parseAutogenDay('7.6')).toBe(8)
  })
})

describe('parseEmailPaused', () => {
  it("is true only for 'true'/'on'", () => {
    expect(parseEmailPaused('true')).toBe(true)
    expect(parseEmailPaused('on')).toBe(true)
    expect(parseEmailPaused('false')).toBe(false)
    expect(parseEmailPaused('')).toBe(false)
    expect(parseEmailPaused(null)).toBe(false)
    expect(parseEmailPaused(undefined)).toBe(false)
  })
})

describe('parseReminderDay', () => {
  it('allows 0 = off, clamps 1–31, defaults to 0', () => {
    expect(parseReminderDay('0')).toBe(0)
    expect(parseReminderDay('')).toBe(0)
    expect(parseReminderDay(null)).toBe(0)
    expect(parseReminderDay('abc')).toBe(0)
    expect(parseReminderDay('14')).toBe(14)
    expect(parseReminderDay('1')).toBe(1)
    expect(parseReminderDay('31')).toBe(31)
    expect(parseReminderDay('32')).toBe(0)
    expect(parseReminderDay('-3')).toBe(0)
    expect(parseReminderDay('13.6')).toBe(14)
  })
})

describe('parseAutoEmailMaster', () => {
  it("true for 'true'/'on', false otherwise", () => {
    expect(parseAutoEmailMaster('true')).toBe(true)
    expect(parseAutoEmailMaster('on')).toBe(true)
    expect(parseAutoEmailMaster('false')).toBe(false)
    expect(parseAutoEmailMaster('')).toBe(false)
    expect(parseAutoEmailMaster(null)).toBe(false)
  })
})

describe('parseEmailMax', () => {
  it('valid range or default', () => {
    expect(parseEmailMax('200')).toBe(200)
    expect(parseEmailMax('1')).toBe(1)
    expect(parseEmailMax('1000')).toBe(1000)
    expect(parseEmailMax('0')).toBe(DDO_EMAIL_MAX_DEFAULT)
    expect(parseEmailMax('2000')).toBe(DDO_EMAIL_MAX_DEFAULT)
    expect(parseEmailMax('x')).toBe(DDO_EMAIL_MAX_DEFAULT)
    expect(parseEmailMax(null)).toBe(DDO_EMAIL_MAX_DEFAULT)
  })
})

describe('parseSignatoryVisible', () => {
  it("defaults to SHOWN (true) unless the value is explicitly 'false'", () => {
    // Only an explicit 'false' hides the block — the inverse default of the
    // other DDO booleans (which default off).
    expect(parseSignatoryVisible('false')).toBe(false)
    // Everything else shows: unset, blank, canonical 'true', raw checkbox 'on'.
    expect(parseSignatoryVisible(null)).toBe(true)
    expect(parseSignatoryVisible(undefined)).toBe(true)
    expect(parseSignatoryVisible('')).toBe(true)
    expect(parseSignatoryVisible('true')).toBe(true)
    expect(parseSignatoryVisible('on')).toBe(true)
  })
})

describe('parseAutogenMax', () => {
  it('defaults to 150 for blank / non-numeric', () => {
    expect(parseAutogenMax(null)).toBe(150)
    expect(parseAutogenMax('')).toBe(150)
    expect(parseAutogenMax('abc')).toBe(150)
  })
  it('clamps out-of-range to the default', () => {
    expect(parseAutogenMax('0')).toBe(150)
    expect(parseAutogenMax('-5')).toBe(150)
    expect(parseAutogenMax('1001')).toBe(150)
  })
  it('accepts valid values 1–1000 (rounding)', () => {
    expect(parseAutogenMax('1')).toBe(1)
    expect(parseAutogenMax('300')).toBe(300)
    expect(parseAutogenMax('1000')).toBe(1000)
    expect(parseAutogenMax('49.6')).toBe(50)
  })
})
